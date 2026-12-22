import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import type { AuthUser } from '../lib/auth-types.js';
import { forbidden, notFound } from '../lib/errors.js';
import { iso } from '../lib/ids.js';
import type { LocationStore } from '../location/location-store.js';
import type { DispatchEngine } from './dispatch.engine.js';
import type { OrderRow } from './order-types.js';
import { buildOrderView, type OrderView } from './presenters.js';
import type { TrackingService } from './tracking.service.js';

export interface RiderLocationInput {
  lat: number;
  lng: number;
  heading?: number | null;
  accuracy_m?: number | null;
}

export interface RiderRouteView {
  rider_id: string;
  capacity: number;
  active_load: number;
  online: boolean;
  stops: Array<{
    order_id: string;
    status: string;
    pickup: { lat: number; lng: number };
    dropoff: { lat: number; lng: number };
    assigned_at: string;
    picked_up_at: string | null;
  }>;
  orders: OrderView[];
}

export class RiderService {
  private readonly db: Db;
  private readonly config: Config;
  private readonly locations: LocationStore;
  private readonly tracking: TrackingService;
  private readonly dispatch: DispatchEngine;

  constructor(
    db: Db,
    config: Config,
    locations: LocationStore,
    tracking: TrackingService,
    dispatch: DispatchEngine,
  ) {
    this.db = db;
    this.config = config;
    this.locations = locations;
    this.tracking = tracking;
    this.dispatch = dispatch;
  }

  /**
   * A ping touches memory only. The location store flushes it to SQLite in a
   * batch, and the SSE fan-out only runs for orders that have a subscriber.
   */
  updateLocation(actor: AuthUser, riderId: string, input: RiderLocationInput): Record<string, unknown> {
    if (actor.role !== 'rider' || actor.id !== riderId) {
      throw forbidden('A rider can only publish their own location');
    }

    const rider = this.db.prepare('SELECT id FROM riders WHERE id = ?').get(riderId);
    if (!rider) throw notFound('RIDER_NOT_FOUND', 'Rider not found');

    const point = this.locations.upsert({
      riderId,
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? null,
      accuracyM: input.accuracy_m ?? null,
    });

    this.tracking.publishRiderLocation(riderId, point);

    return {
      rider_id: riderId,
      lat: point.lat,
      lng: point.lng,
      heading: point.heading,
      online: true,
      recorded_at: iso(point.lastSeenAt),
    };
  }

  getOffers(actor: AuthUser, riderId: string): { offers: Array<{ offer_id: string; order_id: string }> } {
    if (actor.role !== 'admin' && !(actor.role === 'rider' && actor.id === riderId)) {
      throw forbidden('You can only view your own offers');
    }
    const rider = this.db.prepare('SELECT id FROM riders WHERE id = ?').get(riderId);
    if (!rider) throw notFound('RIDER_NOT_FOUND', 'Rider not found');

    return { offers: this.dispatch.listActiveOffers(riderId) };
  }

  getRoute(actor: AuthUser, riderId: string): RiderRouteView {
    if (actor.role !== 'admin' && !(actor.role === 'rider' && actor.id === riderId)) {
      throw forbidden('You can only view your own route');
    }

    const rider = this.db
      .prepare('SELECT id, capacity, active_load FROM riders WHERE id = ?')
      .get(riderId) as { id: string; capacity: number; active_load: number } | undefined;
    if (!rider) throw notFound('RIDER_NOT_FOUND', 'Rider not found');

    const rows = this.db
      .prepare(
        `SELECT a.assigned_at, a.picked_up_at, o.*,
                r.lat AS pickup_lat, r.lng AS pickup_lng
         FROM assignments a
         JOIN orders o ON o.id = a.order_id
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE a.rider_id = ? AND a.status = 'ACTIVE'
         ORDER BY a.assigned_at ASC`,
      )
      .all(riderId) as Array<OrderRow & { assigned_at: number; picked_up_at: number | null; pickup_lat: number; pickup_lng: number }>;

    const now = Date.now();
    return {
      rider_id: riderId,
      capacity: rider.capacity,
      active_load: rider.active_load,
      online: this.locations.isOnline(riderId, now),
      stops: rows.map((row) => ({
        order_id: row.id,
        status: row.status,
        pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
        dropoff: { lat: row.delivery_lat, lng: row.delivery_lng },
        assigned_at: iso(row.assigned_at)!,
        picked_up_at: iso(row.picked_up_at),
      })),
      orders: rows.map((row) => buildOrderView(this.db, this.locations, this.config, row, now)),
    };
  }
}
