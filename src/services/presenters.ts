import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/database.js';
import { estimateEta } from '../lib/geo.js';
import { iso } from '../lib/ids.js';
import { paiseToRupees } from '../lib/money.js';
import type { LocationStore } from '../location/location-store.js';
import type { OrderRow, StoredOrderItem } from './order-types.js';

export interface OrderView {
  id: string;
  status: string;
  total: number;
  subtotal: number;
  delivery_fee: number;
  surge_multiplier: number;
  currency: string;
  payment_status: string;
  customer_id: string;
  restaurant_id: string;
  restaurant: { id: string; name: string; lat: number; lng: number };
  items: Array<{
    menu_item_id: string | null;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  delivery: { lat: number; lng: number; address: string | null };
  rider_id: string | null;
  rider: {
    id: string;
    name: string;
    capacity: number;
    active_load: number;
    online: boolean;
    last_seen_at: string | null;
    lat: number | null;
    lng: number | null;
    heading: number | null;
  } | null;
  eta_seconds: number | null;
  eta_at: string | null;
  batched: boolean;
  batch_size: number;
  cancellation: { reason: string | null; by: string | null; at: string | null } | null;
  created_at: string;
  updated_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
}

export function getOrderRow(db: Db, orderId: string): OrderRow | undefined {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
}

/**
 * Build the single order representation used by REST, SSE snapshots and support
 * tools. Keeping this in one place means a status can never read differently
 * in two channels.
 */
export function buildOrderView(
  db: Db,
  locations: LocationStore,
  config: Config,
  order: OrderRow,
  now = Date.now(),
): OrderView {
  const restaurant = db
    .prepare('SELECT id, name, lat, lng FROM restaurants WHERE id = ?')
    .get(order.restaurant_id) as { id: string; name: string; lat: number; lng: number };

  const storedItems = parseJson<StoredOrderItem[]>(order.items_json, []);
  const items = storedItems.map((item) => ({
    menu_item_id: item.menu_item_id ?? null,
    name: item.name,
    quantity: item.quantity,
    unit_price: paiseToRupees(item.unit_price_paise),
    line_total: paiseToRupees(item.line_total_paise),
  }));

  let rider: OrderView['rider'] = null;
  let activeForRider = 0;

  if (order.assigned_rider_id) {
    const row = db
      .prepare(
        `SELECT r.id, r.capacity, r.active_load, r.last_seen_at, u.name
         FROM riders r JOIN users u ON u.id = r.id WHERE r.id = ?`,
      )
      .get(order.assigned_rider_id) as
      | { id: string; capacity: number; active_load: number; last_seen_at: number | null; name: string }
      | undefined;

    if (row) {
      const point = locations.get(row.id);
      const online = locations.isOnline(row.id, now);
      activeForRider = (
        db
          .prepare("SELECT COUNT(*) AS count FROM assignments WHERE rider_id = ? AND status = 'ACTIVE'")
          .get(row.id) as { count: number }
      ).count;

      rider = {
        id: row.id,
        name: row.name,
        capacity: row.capacity,
        active_load: row.active_load,
        online,
        last_seen_at: iso(point?.lastSeenAt ?? row.last_seen_at),
        lat: point?.lat ?? null,
        lng: point?.lng ?? null,
        heading: point?.heading ?? null,
      };
    }
  }

  let etaSeconds: number | null = null;
  if (order.status === 'DELIVERED') {
    etaSeconds = 0;
  } else if (rider && rider.online && rider.lat !== null && rider.lng !== null) {
    const otherStops = Math.max(0, activeForRider - 1);
    const eta = estimateEta({
      orderStatus: order.status,
      rider: { lat: rider.lat, lng: rider.lng },
      restaurant: { lat: restaurant.lat, lng: restaurant.lng },
      dropoff: { lat: order.delivery_lat, lng: order.delivery_lng },
      speedKmh: config.riderSpeedKmh,
      bufferSeconds: config.etaBufferSeconds,
      stopsBefore: otherStops,
    });
    etaSeconds = eta?.etaSeconds ?? null;
  }

  const batched = ['READY', 'PICKED_UP'].includes(order.status) && activeForRider > 1;

  return {
    id: order.id,
    status: order.status,
    total: paiseToRupees(order.total_paise),
    subtotal: paiseToRupees(order.subtotal_paise),
    delivery_fee: paiseToRupees(order.delivery_fee_paise),
    surge_multiplier: Math.round(order.surge_multiplier * 100) / 100,
    currency: order.currency,
    payment_status: order.payment_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    restaurant,
    items,
    delivery: { lat: order.delivery_lat, lng: order.delivery_lng, address: order.delivery_address },
    rider_id: order.assigned_rider_id,
    rider,
    eta_seconds: etaSeconds,
    eta_at: etaSeconds === null ? null : new Date(now + etaSeconds * 1000).toISOString(),
    batched,
    batch_size: activeForRider,
    cancellation: order.cancelled_at
      ? { reason: order.cancellation_reason, by: order.cancelled_by, at: iso(order.cancelled_at) }
      : null,
    created_at: new Date(order.created_at).toISOString(),
    updated_at: new Date(order.updated_at).toISOString(),
    accepted_at: iso(order.accepted_at),
    ready_at: iso(order.ready_at),
    picked_up_at: iso(order.picked_up_at),
    delivered_at: iso(order.delivered_at),
    cancelled_at: iso(order.cancelled_at),
  };
}
