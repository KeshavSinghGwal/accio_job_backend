import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { clamp, round, zoneKey } from '../lib/geo.js';
import type { LocationStore } from '../location/location-store.js';

export interface SurgeInfo {
  zone: string;
  demand: number;
  supply: number;
  multiplier: number;
}

/**
 * Demand = READY orders in the zone still waiting for a rider (whether an offer
 * is out or not). Supply = online riders in the zone with spare capacity.
 * One waiting order against plenty of riders stays at 1.0x, so the common case
 * is unaffected; a backlog pushes the delivery fee and rider payout up.
 */
export function computeSurge(
  db: Db,
  locations: LocationStore,
  config: Config,
  lat: number,
  lng: number,
  now = Date.now(),
): SurgeInfo {
  const zone = zoneKey(lat, lng);

  const waiting = db
    .prepare(
      `SELECT delivery_lat, delivery_lng FROM orders o
       WHERE o.status = 'READY'
         AND NOT EXISTS (
           SELECT 1 FROM assignments a WHERE a.order_id = o.id AND a.status = 'ACTIVE'
         )`,
    )
    .all() as Array<{ delivery_lat: number; delivery_lng: number }>;

  let demand = 0;
  for (const order of waiting) {
    if (zoneKey(order.delivery_lat, order.delivery_lng) === zone) demand++;
  }

  let supply = 0;
  if (demand > 0) {
    const spare = new Map<string, boolean>();
    const rows = db.prepare('SELECT id FROM riders WHERE active_load < capacity').all() as Array<{ id: string }>;
    for (const row of rows) spare.set(row.id, true);

    // A 2.5 km circle is a close enough proxy for the ~2 km surge cell.
    const nearby = locations.nearest({ lat, lng }, 2.5, now);
    for (const rider of nearby) {
      if (spare.has(rider.riderId)) supply++;
    }
  }

  let multiplier = 1;
  if (demand > 0) {
    if (supply === 0) {
      multiplier = config.maxSurge;
    } else {
      multiplier = clamp(1 + 0.4 * (demand / supply), 1, config.maxSurge);
    }
  }

  return { zone, demand, supply, multiplier: round(multiplier, 2) };
}
