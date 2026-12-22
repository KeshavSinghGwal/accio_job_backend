import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { iso } from '../lib/ids.js';
import type { LocationStore, RiderPoint } from '../location/location-store.js';
import type { RealtimeBroker } from '../realtime/broker.js';
import { buildOrderView, getOrderRow, type OrderView } from './presenters.js';

/**
 * Turns domain changes into SSE events. Everything is derived from the database
 * row plus the live location snapshot at publish time, so subscribers never get
 * a status that the REST API would contradict.
 */
export class TrackingService {
  private readonly db: Db;
  private readonly config: Config;
  private readonly locations: LocationStore;
  private readonly broker: RealtimeBroker;

  constructor(db: Db, config: Config, locations: LocationStore, broker: RealtimeBroker) {
    this.db = db;
    this.config = config;
    this.locations = locations;
    this.broker = broker;
  }

  snapshot(orderId: string, now = Date.now()): OrderView | null {
    const order = getOrderRow(this.db, orderId);
    if (!order) return null;
    return buildOrderView(this.db, this.locations, this.config, order, now);
  }

  publishOrder(
    orderId: string,
    type: 'order.status' | 'order.assigned' | 'rider.status',
    extra: Record<string, unknown> = {},
  ): void {
    if (!this.broker.hasSubscribers(orderId)) return;
    const now = Date.now();
    const view = this.snapshot(orderId, now);
    if (!view) return;

    this.broker.publish(orderId, {
      type,
      order_id: orderId,
      status: view.status,
      at: new Date(now).toISOString(),
      order: view,
      ...extra,
    });

    // Tell open streams that the lifecycle is finished so they can close
    // cleanly instead of waiting for the client to give up.
    if (view.status === 'DELIVERED' || view.status === 'CANCELLED') {
      this.broker.publish(orderId, {
        type: 'stream.close',
        order_id: orderId,
        status: view.status,
        at: new Date(now).toISOString(),
      });
    }
  }

  /**
   * Called on every location ping. Only assigned orders with an open SSE
   * connection pay the cost of recomputing an ETA.
   */
  publishRiderLocation(riderId: string, point: RiderPoint): void {
    const active = this.db
      .prepare(
        `SELECT o.id
         FROM assignments a JOIN orders o ON o.id = a.order_id
         WHERE a.rider_id = ? AND a.status = 'ACTIVE'`,
      )
      .all(riderId) as Array<{ id: string }>;

    if (active.length === 0) return;

    const now = Date.now();
    for (const { id: orderId } of active) {
      if (!this.broker.hasSubscribers(orderId)) continue;
      const view = this.snapshot(orderId, now);
      if (!view || !view.rider) continue;

      this.broker.publish(orderId, {
        type: 'rider.location',
        order_id: orderId,
        rider_id: riderId,
        status: view.status,
        lat: point.lat,
        lng: point.lng,
        heading: point.heading,
        location: { lat: point.lat, lng: point.lng },
        eta_seconds: view.eta_seconds,
        eta_at: view.eta_at,
        at: iso(point.lastSeenAt) ?? new Date(now).toISOString(),
      });
    }
  }

  publishRidersOffline(riderIds: string[]): void {
    if (riderIds.length === 0) return;

    for (const riderId of riderIds) {
      const active = this.db
        .prepare(
          `SELECT a.order_id FROM assignments a
           WHERE a.rider_id = ? AND a.status = 'ACTIVE'`,
        )
        .all(riderId) as Array<{ order_id: string }>;
      for (const row of active) {
        this.publishOrder(row.order_id, 'rider.status', { rider_id: riderId, online: false });
      }
    }
  }
}
