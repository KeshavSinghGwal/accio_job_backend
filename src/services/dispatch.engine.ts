import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { immediate, parseJson } from '../db/database.js';
import { AppError, conflict, notFound } from '../lib/errors.js';
import { directionSimilarity, haversineKm, round, type LatLng } from '../lib/geo.js';
import { iso, newId } from '../lib/ids.js';
import type { LocationStore, NearbyRider } from '../location/location-store.js';
import type { AssignmentRow, OfferRow, OrderRow } from './order-types.js';
import { computeSurge } from './surge.service.js';
import type { TrackingService } from './tracking.service.js';

export interface EngineLogger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

interface JobRow {
  id: number;
  type: string;
  payload_json: string;
  run_at: number;
  status: 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';
  attempts: number;
  max_attempts: number;
  locked_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

type JobResult = { done: true } | { rescheduleAt: number };

interface Candidate {
  rider: NearbyRider;
  activeLoad: number;
  batched: boolean;
}

export interface AcceptOfferResult {
  accepted: true;
  offer_id: string;
  order_id: string;
  assignment_id: string;
  rider_id: string;
  accepted_at: string;
  batched: boolean;
}

const POLL_FALLBACK_MS = 40;
const JOB_TYPES = {
  dispatch: 'dispatch.order',
  expireOffer: 'offer.expire',
} as const;

/**
 * Durable in-process queue and dispatch worker.
 *
 * Every state change that can race (accept vs timeout vs cancel vs another
 * dispatch) runs inside BEGIN IMMEDIATE. SQLite serialises those writers, and
 * the partial unique indexes in schema.sql are a second line of defence.
 */
export class DispatchEngine {
  private readonly db: Db;
  private readonly config: Config;
  private readonly locations: LocationStore;
  private readonly tracking: TrackingService;
  private readonly logger: EngineLogger;

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private waitResolve: (() => void) | null = null;
  private lastCleanupAt = 0;

  constructor(
    db: Db,
    config: Config,
    locations: LocationStore,
    tracking: TrackingService,
    logger: EngineLogger,
  ) {
    this.db = db;
    this.config = config;
    this.locations = locations;
    this.tracking = tracking;
    this.logger = logger;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    // A crash can leave a job in PROCESSING. This is a single-worker queue, so
    // anything marked PROCESSING at boot is stale and safe to put back.
    this.db
      .prepare("UPDATE jobs SET status = 'PENDING', locked_at = NULL, updated_at = ? WHERE status = 'PROCESSING'")
      .run(Date.now());

    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.wake();
    await this.loopPromise;
    this.loopPromise = null;
  }

  wake(): void {
    this.waitResolve?.();
  }

  /** Safe to call inside an open transaction; the worker wakes after it commits. */
  enqueueDispatch(orderId: string, runAt = Date.now()): void {
    this.insertJob(JOB_TYPES.dispatch, { order_id: orderId }, runAt);
    this.wake();
  }

  private enqueueOfferExpiry(offerId: string, orderId: string, runAt: number): void {
    this.insertJob(JOB_TYPES.expireOffer, { offer_id: offerId, order_id: orderId }, runAt);
  }

  private insertJob(type: string, payload: Record<string, unknown>, runAt: number): number {
    const now = Date.now();
    const result = this.db
      .prepare(
        `INSERT INTO jobs (type, payload_json, run_at, status, attempts, max_attempts, created_at, updated_at)
         VALUES (?, ?, ?, 'PENDING', 0, 5, ?, ?)`,
      )
      .run(type, JSON.stringify(payload), runAt, now, now);
    return Number(result.lastInsertRowid);
  }

  listActiveOffers(riderId: string, now = Date.now()): Array<{ offer_id: string; order_id: string }> {
    const rows = this.db
      .prepare(
        `SELECT id, order_id FROM offers
         WHERE rider_id = ? AND status = 'ACTIVE' AND expires_at > ?
         ORDER BY created_at ASC`,
      )
      .all(riderId, now) as Array<{ id: string; order_id: string }>;
    return rows.map((row) => ({ offer_id: row.id, order_id: row.order_id }));
  }

  /**
   * Accept an offer. The offer's expiry is checked inside the same write
   * transaction that creates the assignment, so a request arriving at 30.1s
   * cannot win a race with the timeout worker.
   */
  acceptOffer(riderId: string, offerId: string): AcceptOfferResult {
    const now = Date.now();

    const outcome = immediate(
      this.db,
      (): { success: AcceptOfferResult | null; failure: AppError | null } => {
        const fail = (error: AppError) => ({ success: null, failure: error });

        const offer = this.db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId) as OfferRow | undefined;
        if (!offer) throw notFound('OFFER_NOT_FOUND', 'Offer not found');
        if (offer.rider_id !== riderId) throw notFound('OFFER_NOT_FOUND', 'Offer not found');

        const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(offer.order_id) as OrderRow | undefined;
        if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found');

        if (offer.status === 'ACCEPTED') {
          return fail(
            conflict('OFFER_ALREADY_ACCEPTED', 'This offer has already been accepted', {
              offer_id: offer.id,
              order_id: order.id,
            }),
          );
        }
        if (offer.status === 'CANCELLED') {
          return fail(conflict('OFFER_CANCELLED', 'This offer was cancelled', { offer_id: offer.id }));
        }
        if (offer.status === 'EXPIRED' || now >= offer.expires_at) {
          if (offer.status === 'ACTIVE') {
            this.expireOfferAndContinue(order, offer, now, 'timeout');
          }
          return fail(
            conflict('OFFER_EXPIRED', 'This offer has expired. The order has moved on to another rider.', {
              offer_id: offer.id,
              expires_at: iso(offer.expires_at),
            }),
          );
        }

        // offer.status is ACTIVE and still within its window.
        if (order.status !== 'READY') {
          this.closeOffer(order.id, offer, 'CANCELLED', now, 'ORDER_NOT_DISPATCHABLE');
          return fail(
            conflict('ORDER_NOT_DISPATCHABLE', `Order is ${order.status} and cannot be assigned`, {
              order_id: order.id,
              status: order.status,
            }),
          );
        }

        const existing = this.db
          .prepare("SELECT id FROM assignments WHERE order_id = ? AND status = 'ACTIVE'")
          .get(order.id) as { id: string } | undefined;
        if (existing) {
          this.closeOffer(order.id, offer, 'CANCELLED', now, 'ORDER_ALREADY_ASSIGNED');
          return fail(
            conflict('ORDER_ALREADY_ASSIGNED', 'Another rider already accepted this order', {
              order_id: order.id,
            }),
          );
        }

        if (!this.locations.isOnline(riderId, now)) {
          this.expireOfferAndContinue(order, offer, now, 'rider_offline');
          return fail(
            conflict('RIDER_OFFLINE', 'You are offline. Send a location ping before accepting offers.', {
              offer_id: offer.id,
            }),
          );
        }

        const rider = this.db
          .prepare('SELECT id, capacity, active_load FROM riders WHERE id = ?')
          .get(riderId) as { id: string; capacity: number; active_load: number } | undefined;
        if (!rider) throw notFound('RIDER_NOT_FOUND', 'Rider not found');

        if (rider.active_load >= rider.capacity) {
          this.expireOfferAndContinue(order, offer, now, 'rider_at_capacity');
          return fail(
            conflict('RIDER_AT_CAPACITY', 'You are already carrying the maximum number of orders', {
              capacity: rider.capacity,
              active_load: rider.active_load,
            }),
          );
        }

        const wasBatched = rider.active_load > 0;
        const assignmentId = newId('asg');

        const incremented = this.db
          .prepare('UPDATE riders SET active_load = active_load + 1 WHERE id = ? AND active_load < capacity')
          .run(riderId);
        if (incremented.changes !== 1) {
          this.expireOfferAndContinue(order, offer, now, 'rider_at_capacity');
          return fail(conflict('RIDER_AT_CAPACITY', 'You are already carrying the maximum number of orders'));
        }

        // If the unique active-assignment index fires here the whole transaction
        // (including the load increment) rolls back.
        this.db
          .prepare(
            `INSERT INTO assignments (id, order_id, rider_id, offer_id, status, assigned_at)
             VALUES (?, ?, ?, ?, 'ACTIVE', ?)`,
          )
          .run(assignmentId, order.id, riderId, offer.id, now);

        this.db
          .prepare("UPDATE offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'ACTIVE'")
          .run(now, offer.id);

        const orderUpdated = this.db
          .prepare(
            `UPDATE orders SET assigned_rider_id = ?, updated_at = ?
             WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`,
          )
          .run(riderId, now, order.id);
        if (orderUpdated.changes !== 1) {
          // Rolls back the assignment and load increment above.
          throw conflict('ORDER_ALREADY_ASSIGNED', 'This order is no longer available for assignment');
        }

        this.addEvent(order.id, 'OFFER_ACCEPTED', {
          offer_id: offer.id,
          rider_id: riderId,
          assignment_id: assignmentId,
          batched: wasBatched,
        });
        this.addEvent(order.id, 'RIDER_ASSIGNED', {
          rider_id: riderId,
          assignment_id: assignmentId,
          offer_id: offer.id,
          batched: wasBatched,
        });

        return {
          success: {
            accepted: true,
            offer_id: offer.id,
            order_id: order.id,
            assignment_id: assignmentId,
            rider_id: riderId,
            accepted_at: new Date(now).toISOString(),
            batched: wasBatched,
          },
          failure: null,
        };
      },
    );

    this.wake();

    if (outcome.success) {
      this.tracking.publishOrder(outcome.success.order_id, 'order.assigned', {
        rider_id: outcome.success.rider_id,
        previous_status: 'READY',
        batched: outcome.success.batched,
      });
      return outcome.success;
    }

    throw outcome.failure ?? new AppError(500, 'INTERNAL_ERROR', 'Offer acceptance failed unexpectedly');
  }

  private closeOffer(
    orderId: string,
    offer: OfferRow,
    status: 'EXPIRED' | 'CANCELLED',
    now: number,
    reason: string,
    enqueueNext = false,
  ): void {
    this.db
      .prepare("UPDATE offers SET status = ?, responded_at = ? WHERE id = ? AND status = 'ACTIVE'")
      .run(status, now, offer.id);
    this.addEvent(orderId, status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_CANCELLED', {
      offer_id: offer.id,
      rider_id: offer.rider_id,
      reason,
    });
    if (enqueueNext) this.enqueueNextIfWaiting(orderId, now);
  }

  private expireOfferAndContinue(order: OrderRow, offer: OfferRow, now: number, reason: string): void {
    this.closeOffer(order.id, offer, 'EXPIRED', now, reason, true);
  }

  private enqueueNextIfWaiting(orderId: string, now: number): void {
    const order = this.db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as
      | { status: string }
      | undefined;
    if (!order || order.status !== 'READY') return;
    const active = this.db
      .prepare("SELECT id FROM assignments WHERE order_id = ? AND status = 'ACTIVE'")
      .get(orderId);
    if (active) return;
    this.enqueueDispatch(orderId, now);
  }

  private addEvent(orderId: string, type: string, data: Record<string, unknown>, now = Date.now()): void {
    this.db
      .prepare('INSERT INTO order_events (order_id, type, data_json, created_at) VALUES (?, ?, ?, ?)')
      .run(orderId, type, JSON.stringify(data), now);
  }

  // ---------------------------------------------------------------------------
  // Worker loop
  // ---------------------------------------------------------------------------

  private async loop(): Promise<void> {
    while (this.running) {
      let job: JobRow | null = null;

      try {
        job = this.claimNext();
      } catch (error) {
        this.logger.error({ err: error }, 'dispatch worker could not claim a job');
        await this.wait(POLL_FALLBACK_MS * 5);
        continue;
      }

      if (!job) {
        await this.wait(POLL_FALLBACK_MS);
        continue;
      }

      try {
        const result = this.processJob(job);
        this.finishJob(job, result);
      } catch (error) {
        this.failJob(job, error);
      }

      // Let HTTP handlers and location pings run between jobs.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.waitResolve === done) this.waitResolve = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.waitResolve = done;
    });
  }

  private claimNext(): JobRow | null {
    const now = Date.now();
    return immediate(this.db, () => {
      const job = this.db
        .prepare(
          `SELECT * FROM jobs
           WHERE status = 'PENDING' AND run_at <= ?
           ORDER BY run_at ASC, id ASC LIMIT 1`,
        )
        .get(now) as JobRow | undefined;
      if (!job) return null;

      this.db
        .prepare("UPDATE jobs SET status = 'PROCESSING', locked_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'")
        .run(now, now, job.id);
      return job;
    });
  }

  private processJob(job: JobRow): JobResult {
    const payload = parseJson<Record<string, string>>(job.payload_json, {});

    if (job.type === JOB_TYPES.dispatch) {
      const orderId = payload.order_id;
      if (!orderId) return { done: true };
      return this.handleDispatchJob(orderId);
    }

    if (job.type === JOB_TYPES.expireOffer) {
      const offerId = payload.offer_id;
      if (!offerId) return { done: true };
      return this.handleOfferExpiry(offerId);
    }

    this.logger.warn({ jobId: job.id, type: job.type }, 'unknown job type, dropping');
    return { done: true };
  }

  private finishJob(job: JobRow, result: JobResult): void {
    const now = Date.now();
    if ('rescheduleAt' in result) {
      this.db
        .prepare("UPDATE jobs SET status = 'PENDING', run_at = ?, locked_at = NULL, updated_at = ? WHERE id = ?")
        .run(result.rescheduleAt, now, job.id);
    } else {
      this.db
        .prepare("UPDATE jobs SET status = 'DONE', locked_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?")
        .run(now, job.id);
    }

    if (now - this.lastCleanupAt > 60_000) {
      this.lastCleanupAt = now;
      this.db
        .prepare("DELETE FROM jobs WHERE status IN ('DONE', 'FAILED') AND updated_at < ?")
        .run(now - 60 * 60 * 1000);
    }
  }

  private failJob(job: JobRow, error: unknown): void {
    const now = Date.now();
    const attempts = job.attempts + 1;
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error({ err: error, jobId: job.id, type: job.type, attempts }, 'job failed');

    if (attempts >= job.max_attempts) {
      this.db
        .prepare("UPDATE jobs SET status = 'FAILED', attempts = ?, locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?")
        .run(attempts, message.slice(0, 1000), now, job.id);
    } else {
      const backoff = Math.min(10_000, 250 * 2 ** attempts);
      this.db
        .prepare("UPDATE jobs SET status = 'PENDING', attempts = ?, run_at = ?, locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?")
        .run(attempts, now + backoff, message.slice(0, 1000), now, job.id);
    }
  }

  // ---------------------------------------------------------------------------
  // Dispatch
  // ---------------------------------------------------------------------------

  private handleDispatchJob(orderId: string): JobResult {
    const now = Date.now();

    const outcome = immediate(this.db, (): 'skip' | 'no_candidate' | 'dispatched' => {
      const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
      if (!order || order.status !== 'READY' || order.payment_status !== 'SUCCEEDED') return 'skip';

      const hasAssignment = this.db
        .prepare("SELECT id FROM assignments WHERE order_id = ? AND status = 'ACTIVE'")
        .get(orderId);
      if (hasAssignment) return 'skip';

      const hasOffer = this.db
        .prepare("SELECT id FROM offers WHERE order_id = ? AND status = 'ACTIVE'")
        .get(orderId);
      if (hasOffer) return 'skip';

      const restaurant = this.db
        .prepare('SELECT id, name, lat, lng FROM restaurants WHERE id = ?')
        .get(order.restaurant_id) as { id: string; name: string; lat: number; lng: number };

      const pickup: LatLng = { lat: restaurant.lat, lng: restaurant.lng };
      const dropoff: LatLng = { lat: order.delivery_lat, lng: order.delivery_lng };

      const surge = computeSurge(this.db, this.locations, this.config, dropoff.lat, dropoff.lng, now);
      const candidate = this.pickCandidate(order, pickup, dropoff, surge.multiplier, now);

      if (!candidate) return 'no_candidate';

      const attempt = (
        this.db.prepare('SELECT COUNT(*) AS count FROM offers WHERE order_id = ?').get(orderId) as { count: number }
      ).count + 1;

      const deliveryKm = haversineKm(pickup, dropoff);
      const payoutPaise = Math.round(
        (this.config.riderBasePayPaise + this.config.riderPerKmPaise * (candidate.rider.distanceKm + deliveryKm)) *
          surge.multiplier,
      );

      const offerId = newId('off');
      const expiresAt = now + this.config.offerTimeoutMs;

      this.db
        .prepare(
          `INSERT INTO offers
             (id, order_id, rider_id, status, attempt, distance_km, pickup_distance_km,
              payout_paise, surge_multiplier, batched, created_at, expires_at)
           VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          offerId,
          orderId,
          candidate.rider.riderId,
          attempt,
          round(candidate.rider.distanceKm, 4),
          round(candidate.rider.distanceKm, 4),
          payoutPaise,
          surge.multiplier,
          candidate.batched ? 1 : 0,
          now,
          expiresAt,
        );

      this.addEvent(
        orderId,
        'OFFER_SENT',
        {
          offer_id: offerId,
          rider_id: candidate.rider.riderId,
          attempt,
          distance_km: round(candidate.rider.distanceKm, 3),
          batched: candidate.batched,
          expires_at: iso(expiresAt),
        },
        now,
      );

      this.enqueueOfferExpiry(offerId, orderId, expiresAt);
      return 'dispatched';
    });

    // Only "nobody was in range" is worth retrying. Cancelled or already
    // assigned orders finish the job so it does not spin forever.
    return outcome === 'no_candidate' ? { rescheduleAt: now + this.config.dispatchRetryMs } : { done: true };
  }

  private pickCandidate(
    order: OrderRow,
    pickup: LatLng,
    dropoff: LatLng,
    surgeMultiplier: number,
    now: number,
  ): Candidate | null {
    // Surge widens the search ring a little so a hot zone gets a rider sooner.
    const radiusKm = this.config.dispatchRadiusKm * (1 + 0.35 * (surgeMultiplier - 1));
    const nearby = this.locations.nearest(pickup, radiusKm, now);
    if (nearby.length === 0) return null;

    const activeOfferRiders = new Set(
      (this.db.prepare("SELECT rider_id FROM offers WHERE status = 'ACTIVE'").all() as Array<{ rider_id: string }>).map(
        (row) => row.rider_id,
      ),
    );
    // "Accept within 30s or it moves to the next rider": don't hand the same
    // order straight back to a rider who just let an offer expire. After five
    // minutes the order can try them again if the pool was exhausted.
    const recentlyOffered = new Set(
      (
        this.db
          .prepare('SELECT DISTINCT rider_id FROM offers WHERE order_id = ? AND created_at > ?')
          .all(order.id, now - 5 * 60_000) as Array<{ rider_id: string }>
      ).map((row) => row.rider_id),
    );
    const riderRows = this.db
      .prepare('SELECT id, capacity, active_load FROM riders WHERE active_load < capacity')
      .all() as Array<{ id: string; capacity: number; active_load: number }>;
    const loads = new Map(riderRows.map((row) => [row.id, row]));

    let batchCandidate: Candidate | null = null;

    for (const rider of nearby) {
      if (activeOfferRiders.has(rider.riderId)) continue;
      if (recentlyOffered.has(rider.riderId)) continue;
      const load = loads.get(rider.riderId);
      if (!load) continue;

      if (load.active_load === 0) {
        return { rider, activeLoad: 0, batched: false };
      }

      // A loaded rider is only considered when nobody idle is in range. This
      // keeps the "nearest free rider" guarantee for the normal case and turns
      // batching into a fallback that adds throughput under pressure.
      if (
        !batchCandidate &&
        load.active_load < this.config.maxBatchOrders &&
        load.active_load < load.capacity &&
        this.isBatchCompatible(rider.riderId, rider, pickup, dropoff)
      ) {
        batchCandidate = { rider, activeLoad: load.active_load, batched: true };
      }
    }

    return batchCandidate;
  }

  private isBatchCompatible(riderId: string, riderPoint: NearbyRider, newPickup: LatLng, newDropoff: LatLng): boolean {
    const active = this.db
      .prepare(
        `SELECT o.delivery_lat, o.delivery_lng, r.lat AS pickup_lat, r.lng AS pickup_lng
         FROM assignments a
         JOIN orders o ON o.id = a.order_id
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE a.rider_id = ? AND a.status = 'ACTIVE'`,
      )
      .all(riderId) as Array<{ delivery_lat: number; delivery_lng: number; pickup_lat: number; pickup_lng: number }>;

    if (active.length === 0 || active.length >= this.config.maxBatchOrders) return false;

    const riderPos: LatLng = { lat: riderPoint.lat, lng: riderPoint.lng };
    const pickupClose = active.some((existing) => {
      const existingPickup = { lat: existing.pickup_lat, lng: existing.pickup_lng };
      const existingDrop = { lat: existing.delivery_lat, lng: existing.delivery_lng };
      const best = Math.min(
        haversineKm(newPickup, riderPos),
        haversineKm(newPickup, existingPickup),
        haversineKm(newPickup, existingDrop),
      );
      return best <= this.config.batchPickupRadiusKm;
    });
    if (!pickupClose) return false;

    return active.some((existing) => {
      const existingPickup = { lat: existing.pickup_lat, lng: existing.pickup_lng };
      const existingDrop = { lat: existing.delivery_lat, lng: existing.delivery_lng };
      const sameDirection = directionSimilarity(existingPickup, existingDrop, newDropoff) >= 0.2;
      const dropsNearEachOther = haversineKm(existingDrop, newDropoff) <= this.config.batchDropoffRadiusKm;
      return sameDirection || dropsNearEachOther;
    });
  }

  // ---------------------------------------------------------------------------
  // Offer timeout
  // ---------------------------------------------------------------------------

  private handleOfferExpiry(offerId: string): JobResult {
    const now = Date.now();
    let earlyBy: number | null = null;

    immediate(this.db, () => {
      const offer = this.db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId) as OfferRow | undefined;
      if (!offer || offer.status !== 'ACTIVE') return;
      if (now < offer.expires_at) {
        earlyBy = offer.expires_at;
        return;
      }

      this.closeOffer(offer.order_id, offer, 'EXPIRED', now, 'timeout', true);
    });

    return earlyBy === null ? { done: true } : { rescheduleAt: earlyBy };
  }

  /** Aggregates for /health and tests. */
  queueStats(): { pending: number; processing: number; failed: number; done: number } {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all() as Array<{
      status: string;
      count: number;
    }>;
    const stats = { pending: 0, processing: 0, failed: 0, done: 0 };
    for (const row of rows) {
      if (row.status === 'PENDING') stats.pending = row.count;
      else if (row.status === 'PROCESSING') stats.processing = row.count;
      else if (row.status === 'FAILED') stats.failed = row.count;
      else if (row.status === 'DONE') stats.done = row.count;
    }
    return stats;
  }

  activeAssignmentsForRider(riderId: string): AssignmentRow[] {
    return this.db
      .prepare("SELECT * FROM assignments WHERE rider_id = ? AND status = 'ACTIVE' ORDER BY assigned_at ASC")
      .all(riderId) as AssignmentRow[];
  }
}
