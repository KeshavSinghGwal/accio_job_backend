import type { Db } from '../db/database.js';
import { immediate } from '../db/database.js';
import { haversineKm, round, type LatLng } from '../lib/geo.js';

export interface RiderPoint {
  riderId: string;
  lat: number;
  lng: number;
  heading: number | null;
  accuracyM: number | null;
  lastSeenAt: number;
  online: boolean;
  cell: string;
}

export interface NearbyRider extends RiderPoint {
  distanceKm: number;
}

export interface LocationStoreOptions {
  flushMs: number;
  sweepMs: number;
  offlineAfterMs: number;
  cellSizeDeg: number;
}

export interface PingInput {
  riderId: string;
  lat: number;
  lng: number;
  heading?: number | null;
  accuracyM?: number | null;
  at?: number;
}

/**
 * Presence and nearest-rider index.
 *
 * Pings never hit SQLite synchronously. They update an in-memory grid (one map
 * lookup per ping) and are coalesced into a single batch upsert every
 * `flushMs`. That keeps a 5-second ping from 100 riders at ~4 tiny transactions
 * per second instead of 20 individual writes per second, and it bounds a burst
 * to one row per rider rather than an append-only history.
 */
export class LocationStore {
  private readonly db: Db;
  private readonly options: LocationStoreOptions;
  private readonly points = new Map<string, RiderPoint>();
  private readonly cells = new Map<string, Set<string>>();
  private readonly dirty = new Map<string, RiderPoint>();
  private flushTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private started = false;

  onRidersOffline: ((riderIds: string[]) => void) | null = null;

  constructor(db: Db, options: LocationStoreOptions) {
    this.db = db;
    this.options = options;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.loadFromDatabase();
    this.sweep(Date.now(), true);

    this.flushTimer = setInterval(() => this.flush(), this.options.flushMs);
    this.sweepTimer = setInterval(() => {
      const wentOffline = this.sweep(Date.now(), true);
      if (wentOffline.length > 0) this.onRidersOffline?.(wentOffline);
    }, this.options.sweepMs);
    this.flushTimer.unref?.();
    this.sweepTimer.unref?.();
  }

  stop(): void {
    this.started = false;
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.flushTimer = null;
    this.sweepTimer = null;
    this.flush();
  }

  private loadFromDatabase(): void {
    const rows = this.db
      .prepare(
        `SELECT rl.rider_id, rl.lat, rl.lng, rl.heading, rl.accuracy_m, rl.updated_at,
                r.online, r.last_seen_at
         FROM rider_locations rl
         JOIN riders r ON r.id = rl.rider_id`,
      )
      .all() as Array<{
      rider_id: string;
      lat: number;
      lng: number;
      heading: number | null;
      accuracy_m: number | null;
      updated_at: number;
      online: number;
      last_seen_at: number | null;
    }>;

    for (const row of rows) {
      const point: RiderPoint = {
        riderId: row.rider_id,
        lat: row.lat,
        lng: row.lng,
        heading: row.heading,
        accuracyM: row.accuracy_m,
        lastSeenAt: row.last_seen_at ?? row.updated_at,
        online: row.online === 1,
        cell: '',
      };
      point.cell = this.cellKey(point.lat, point.lng);
      this.put(point);
    }
  }

  private cellKey(lat: number, lng: number): string {
    const size = this.options.cellSizeDeg;
    return `${Math.floor(lat / size)}:${Math.floor(lng / size)}`;
  }

  private put(point: RiderPoint): void {
    const previous = this.points.get(point.riderId);
    if (previous && previous.cell !== point.cell) {
      const oldBucket = this.cells.get(previous.cell);
      oldBucket?.delete(point.riderId);
      if (oldBucket && oldBucket.size === 0) this.cells.delete(previous.cell);
    }

    this.points.set(point.riderId, point);
    let bucket = this.cells.get(point.cell);
    if (!bucket) {
      bucket = new Set<string>();
      this.cells.set(point.cell, bucket);
    }
    bucket.add(point.riderId);
  }

  /** Apply a location ping in memory. Persistence happens in the next flush. */
  upsert(input: PingInput): RiderPoint {
    const at = input.at ?? Date.now();
    const existing = this.points.get(input.riderId);
    const point: RiderPoint = {
      riderId: input.riderId,
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? null,
      accuracyM: input.accuracyM ?? null,
      lastSeenAt: at,
      online: true,
      cell: this.cellKey(input.lat, input.lng),
    };

    // Reuse the object when the rider stays in the same cell; this is the hot path.
    if (existing && existing.cell === point.cell) {
      existing.lat = point.lat;
      existing.lng = point.lng;
      existing.heading = point.heading;
      existing.accuracyM = point.accuracyM;
      existing.lastSeenAt = at;
      existing.online = true;
      this.dirty.set(point.riderId, existing);
      return existing;
    }

    this.put(point);
    this.dirty.set(point.riderId, point);
    return point;
  }

  get(riderId: string): RiderPoint | null {
    return this.points.get(riderId) ?? null;
  }

  isOnline(riderId: string, now = Date.now()): boolean {
    const point = this.points.get(riderId);
    if (!point || !point.online) return false;
    return now - point.lastSeenAt <= this.options.offlineAfterMs;
  }

  /**
   * Riders within `radiusKm`, nearest first. Only the grid cells that intersect
   * the bounding box are visited, so cost scales with local rider density, not
   * with the total number of riders.
   */
  nearest(center: LatLng, radiusKm: number, now = Date.now()): NearbyRider[] {
    const size = this.options.cellSizeDeg;
    const latDelta = radiusKm / 111.32;
    const cosLat = Math.max(0.01, Math.cos((center.lat * Math.PI) / 180));
    const lngDelta = radiusKm / (111.32 * cosLat);

    const minLatCell = Math.floor((center.lat - latDelta) / size);
    const maxLatCell = Math.floor((center.lat + latDelta) / size);
    const minLngCell = Math.floor((center.lng - lngDelta) / size);
    const maxLngCell = Math.floor((center.lng + lngDelta) / size);

    const found: NearbyRider[] = [];
    for (let latCell = minLatCell; latCell <= maxLatCell; latCell++) {
      for (let lngCell = minLngCell; lngCell <= maxLngCell; lngCell++) {
        const bucket = this.cells.get(`${latCell}:${lngCell}`);
        if (!bucket) continue;

        for (const riderId of bucket) {
          const point = this.points.get(riderId);
          if (!point || !point.online) continue;
          if (now - point.lastSeenAt > this.options.offlineAfterMs) continue;

          const distanceKm = haversineKm(center, point);
          if (distanceKm <= radiusKm) {
            found.push({ ...point, distanceKm: round(distanceKm, 4) });
          }
        }
      }
    }

    found.sort((a, b) => a.distanceKm - b.distanceKm);
    return found;
  }

  /**
   * Flip stale riders offline in memory and in SQLite. Returns the rider ids
   * that changed state so callers can notify subscribers.
   */
  sweep(now = Date.now(), persist = false): string[] {
    const cutoff = now - this.options.offlineAfterMs;
    const wentOffline: string[] = [];

    for (const point of this.points.values()) {
      if (point.online && point.lastSeenAt < cutoff) {
        point.online = false;
        wentOffline.push(point.riderId);
        this.dirty.set(point.riderId, point);
      }
    }

    if (persist) {
      this.db
        .prepare('UPDATE riders SET online = 0 WHERE online = 1 AND (last_seen_at IS NULL OR last_seen_at < ?)')
        .run(cutoff);
      for (const riderId of wentOffline) {
        this.db.prepare('UPDATE riders SET online = 0 WHERE id = ?').run(riderId);
      }
    }

    return wentOffline;
  }

  /** Persist buffered pings in one transaction. Returns rows written. */
  flush(): number {
    if (this.dirty.size === 0) return 0;

    const batch = [...this.dirty.values()];
    this.dirty.clear();

    const upsertLocation = this.db.prepare(
      `INSERT INTO rider_locations (rider_id, lat, lng, heading, accuracy_m, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(rider_id) DO UPDATE SET
         lat = excluded.lat,
         lng = excluded.lng,
         heading = excluded.heading,
         accuracy_m = excluded.accuracy_m,
         updated_at = excluded.updated_at`,
    );
    const upsertPresence = this.db.prepare(
      'UPDATE riders SET online = ?, last_seen_at = ? WHERE id = ?',
    );

    immediate(this.db, () => {
      for (const point of batch) {
        upsertLocation.run(point.riderId, point.lat, point.lng, point.heading, point.accuracyM, point.lastSeenAt);
        upsertPresence.run(point.online ? 1 : 0, point.lastSeenAt, point.riderId);
      }
    });

    return batch.length;
  }

  /** Used by tests and ops tooling. */
  stats(): { tracked: number; online: number; dirty: number } {
    const now = Date.now();
    let online = 0;
    for (const point of this.points.values()) {
      if (point.online && now - point.lastSeenAt <= this.options.offlineAfterMs) online++;
    }
    return { tracked: this.points.size, online, dirty: this.dirty.size };
  }
}
