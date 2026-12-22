import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { haversineKm, round } from '../lib/geo.js';
import { iso } from '../lib/ids.js';
import type { LocationStore } from '../location/location-store.js';
import type { AssignmentRow, OfferRow, OrderRow } from './order-types.js';

export type DelayReason =
  | 'NOT_DELAYED'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_NOT_ACCEPTED'
  | 'RESTAURANT_PREPARING'
  | 'NO_RIDER_AVAILABLE'
  | 'AWAITING_RIDER_ACCEPTANCE'
  | 'AWAITING_PICKUP'
  | 'RIDER_OFFLINE'
  | 'RIDER_TRANSIT_DELAY'
  | 'DELIVERED_LATE'
  | 'ON_TIME'
  | 'CANCELLED';

export interface DelayDiagnosis {
  order_id: string;
  order_status: string;
  delayed: boolean;
  reason: DelayReason;
  stage: string;
  delay_seconds: number;
  waited_seconds: number;
  threshold_seconds: number;
  summary: string;
  evidence: Record<string, unknown>;
}

/**
 * Stage thresholds are intentionally explicit. Ops can tune them later, and
 * support can explain exactly which threshold was crossed instead of guessing.
 */
export const DELAY_THRESHOLDS = {
  paymentSeconds: 120,
  acceptSeconds: 180,
  prepareSeconds: 600,
  dispatchSeconds: 45,
  pickupSeconds: 180,
  transitGraceSeconds: 300,
  deliveredGraceSeconds: 240,
};

function seconds(ms: number): number {
  return Math.max(0, Math.round(ms / 1000));
}

function lastEventAt(db: Db, orderId: string, type: string): number | null {
  const row = db
    .prepare('SELECT created_at FROM order_events WHERE order_id = ? AND type = ? ORDER BY id DESC LIMIT 1')
    .get(orderId, type) as { created_at: number } | undefined;
  return row?.created_at ?? null;
}

/**
 * Pure diagnosis from stored timestamps. No status is inferred from the
 * question or from a model: every answer points back to these fields.
 */
export function diagnoseDelay(
  db: Db,
  config: Config,
  locations: LocationStore,
  order: OrderRow,
  now = Date.now(),
): DelayDiagnosis {
  const restaurant = db
    .prepare('SELECT lat, lng, name FROM restaurants WHERE id = ?')
    .get(order.restaurant_id) as { lat: number; lng: number; name: string };
  const directDistanceKm = haversineKm(
    { lat: restaurant.lat, lng: restaurant.lng },
    { lat: order.delivery_lat, lng: order.delivery_lng },
  );
  const travelSeconds = Math.round((directDistanceKm / Math.max(1, config.riderSpeedKmh)) * 3600);

  const base = {
    order_id: order.id,
    order_status: order.status,
    delayed: false,
    delay_seconds: 0,
    waited_seconds: 0,
    threshold_seconds: 0,
    evidence: {
      restaurant: { id: order.restaurant_id, name: restaurant.name },
      direct_distance_km: round(directDistanceKm, 3),
      travel_seconds_estimate: travelSeconds,
    } as Record<string, unknown>,
  };

  const make = (
    fields: Pick<DelayDiagnosis, 'delayed' | 'reason' | 'stage' | 'delay_seconds' | 'waited_seconds' | 'threshold_seconds' | 'summary'>,
    extraEvidence: Record<string, unknown> = {},
  ): DelayDiagnosis => ({
    ...base,
    ...fields,
    evidence: { ...base.evidence, ...extraEvidence },
  });

  if (order.status === 'CANCELLED') {
    return make({
      delayed: false,
      reason: 'CANCELLED',
      stage: 'closed',
      delay_seconds: 0,
      waited_seconds: 0,
      threshold_seconds: 0,
      summary: `Order was cancelled (${order.cancellation_reason ?? 'no reason recorded'}).`,
    }, { cancellation_reason: order.cancellation_reason, cancelled_by: order.cancelled_by });
  }

  if (order.status === 'PAYMENT_PENDING') {
    const waited = seconds(now - order.created_at);
    const threshold = DELAY_THRESHOLDS.paymentSeconds;
    const overdue = waited - threshold;
    if (overdue > 0) {
      return make({
        delayed: true,
        reason: 'PAYMENT_PENDING',
        stage: 'payment',
        delay_seconds: overdue,
        waited_seconds: waited,
        threshold_seconds: threshold,
        summary: `Payment is still pending ${waited}s after checkout; the order has not reached the restaurant.`,
      });
    }
    return make({
      delayed: false,
      reason: 'NOT_DELAYED',
      stage: 'payment',
      delay_seconds: 0,
      waited_seconds: waited,
      threshold_seconds: threshold,
      summary: 'Waiting for payment confirmation; this is still within the payment window.',
    });
  }

  if (order.status === 'PLACED') {
    const placedAt = lastEventAt(db, order.id, 'PAYMENT_SUCCEEDED') ?? order.created_at;
    const waited = seconds(now - placedAt);
    const threshold = DELAY_THRESHOLDS.acceptSeconds;
    const overdue = waited - threshold;
    if (overdue > 0) {
      return make({
        delayed: true,
        reason: 'RESTAURANT_NOT_ACCEPTED',
        stage: 'restaurant_accept',
        delay_seconds: overdue,
        waited_seconds: waited,
        threshold_seconds: threshold,
        summary: `${restaurant.name} has not accepted the order ${waited}s after payment (threshold ${threshold}s).`,
      }, { placed_at: iso(placedAt) });
    }
    return make({
      delayed: false,
      reason: 'NOT_DELAYED',
      stage: 'restaurant_accept',
      delay_seconds: 0,
      waited_seconds: waited,
      threshold_seconds: threshold,
      summary: `Waiting for ${restaurant.name} to accept; this is still within the acceptance window.`,
    }, { placed_at: iso(placedAt) });
  }

  if (order.status === 'ACCEPTED') {
    const waited = seconds(now - (order.accepted_at ?? order.updated_at));
    const threshold = DELAY_THRESHOLDS.prepareSeconds;
    const overdue = waited - threshold;
    if (overdue > 0) {
      return make({
        delayed: true,
        reason: 'RESTAURANT_PREPARING',
        stage: 'kitchen',
        delay_seconds: overdue,
        waited_seconds: waited,
        threshold_seconds: threshold,
        summary: `${restaurant.name} has been preparing the order for ${waited}s (threshold ${threshold}s).`,
      });
    }
    return make({
      delayed: false,
      reason: 'NOT_DELAYED',
      stage: 'kitchen',
      delay_seconds: 0,
      waited_seconds: waited,
      threshold_seconds: threshold,
      summary: `${restaurant.name} accepted the order and is preparing it (${waited}s of the ${threshold}s prep window used).`,
    });
  }

  if (order.status === 'READY') {
    const readyAt = order.ready_at ?? order.updated_at;
    const waited = seconds(now - readyAt);
    const assignment = db
      .prepare("SELECT * FROM assignments WHERE order_id = ? AND status = 'ACTIVE'")
      .get(order.id) as AssignmentRow | undefined;

    if (assignment) {
      const rider = db
        .prepare('SELECT u.name, r.active_load, r.capacity FROM riders r JOIN users u ON u.id = r.id WHERE r.id = ?')
        .get(assignment.rider_id) as { name: string; active_load: number; capacity: number } | undefined;
      const online = locations.isOnline(assignment.rider_id, now);
      const threshold = DELAY_THRESHOLDS.pickupSeconds;
      const overdue = waited - threshold;

      if (!online) {
        return make({
          delayed: true,
          reason: 'RIDER_OFFLINE',
          stage: 'pickup',
          delay_seconds: waited,
          waited_seconds: waited,
          threshold_seconds: threshold,
          summary: `Rider ${rider?.name ?? assignment.rider_id} accepted the order but has been silent for over ${Math.round(config.offlineAfterMs / 1000)}s.`,
        }, { rider_id: assignment.rider_id, rider_online: false, assigned_at: iso(assignment.assigned_at) });
      }

      if (overdue > 0) {
        return make({
          delayed: true,
          reason: 'AWAITING_PICKUP',
          stage: 'pickup',
          delay_seconds: overdue,
          waited_seconds: waited,
          threshold_seconds: threshold,
          summary: `Rider ${rider?.name ?? assignment.rider_id} accepted the order ${waited}s ago but has not picked it up yet (threshold ${threshold}s).`,
        }, { rider_id: assignment.rider_id, rider_online: true, assigned_at: iso(assignment.assigned_at) });
      }

      return make({
        delayed: false,
        reason: 'NOT_DELAYED',
        stage: 'pickup',
        delay_seconds: 0,
        waited_seconds: waited,
        threshold_seconds: threshold,
        summary: `Rider ${rider?.name ?? assignment.rider_id} is assigned and expected to pick up within the pickup window (${waited}s of ${threshold}s used).`,
      }, { rider_id: assignment.rider_id, rider_online: true, assigned_at: iso(assignment.assigned_at) });
    }

    const offer = db
      .prepare("SELECT * FROM offers WHERE order_id = ? AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1")
      .get(order.id) as OfferRow | undefined;
    const offersTried = (
      db.prepare('SELECT COUNT(*) AS count FROM offers WHERE order_id = ?').get(order.id) as { count: number }
    ).count;
    const threshold = DELAY_THRESHOLDS.dispatchSeconds;
    const overdue = waited - threshold;
    const offerEvidence: Record<string, unknown> = {
      offers_tried: offersTried,
      active_offer: offer
        ? { offer_id: offer.id, rider_id: offer.rider_id, expires_at: iso(offer.expires_at) }
        : null,
    };

    if (overdue > 0) {
      if (offer) {
        return make({
          delayed: true,
          reason: 'AWAITING_RIDER_ACCEPTANCE',
          stage: 'dispatch',
          delay_seconds: overdue,
          waited_seconds: waited,
          threshold_seconds: threshold,
          summary: `Order has been READY for ${waited}s and offer #${offer.attempt} is waiting for the rider to respond (threshold ${threshold}s).`,
        }, offerEvidence);
      }
      return make({
        delayed: true,
        reason: 'NO_RIDER_AVAILABLE',
        stage: 'dispatch',
        delay_seconds: overdue,
        waited_seconds: waited,
        threshold_seconds: threshold,
        summary: `Order has been READY for ${waited}s with no rider assigned; ${offersTried} offer(s) attempted so far (threshold ${threshold}s).`,
      }, offerEvidence);
    }

    return make({
      delayed: false,
      reason: 'NOT_DELAYED',
      stage: 'dispatch',
      delay_seconds: 0,
      waited_seconds: waited,
      threshold_seconds: threshold,
      summary: offer
        ? `Order is READY and offer #${offer.attempt} is with a nearby rider (${waited}s of ${threshold}s dispatch window used).`
        : `Order is READY and queued for rider assignment (${waited}s of ${threshold}s dispatch window used).`,
    }, offerEvidence);
  }

  if (order.status === 'PICKED_UP') {
    const pickedUpAt = order.picked_up_at ?? order.updated_at;
    const waited = seconds(now - pickedUpAt);
    const expectedRemaining = travelSeconds + config.etaBufferSeconds;
    const threshold = expectedRemaining + DELAY_THRESHOLDS.transitGraceSeconds;
    const overdue = waited - threshold;
    const riderId = order.assigned_rider_id;
    const online = riderId ? locations.isOnline(riderId, now) : false;
    const evidence = {
      picked_up_at: iso(pickedUpAt),
      rider_id: riderId,
      rider_online: online,
      expected_remaining_seconds: expectedRemaining,
      grace_seconds: DELAY_THRESHOLDS.transitGraceSeconds,
    };

    if (riderId && !online) {
      return make({
        delayed: true,
        reason: 'RIDER_OFFLINE',
        stage: 'transit',
        delay_seconds: waited,
        waited_seconds: waited,
        threshold_seconds: threshold,
        summary: `The rider picked up the order ${waited}s ago but their location has been silent for over ${Math.round(config.offlineAfterMs / 1000)}s.`,
      }, evidence);
    }

    if (overdue > 0) {
      return make({
        delayed: true,
        reason: 'RIDER_TRANSIT_DELAY',
        stage: 'transit',
        delay_seconds: overdue,
        waited_seconds: waited,
        threshold_seconds: threshold,
        summary: `The rider has been in transit for ${waited}s; the trip estimate plus grace period is ${threshold}s.`,
      }, evidence);
    }

    return make({
      delayed: false,
      reason: 'NOT_DELAYED',
      stage: 'transit',
      delay_seconds: 0,
      waited_seconds: waited,
      threshold_seconds: threshold,
      summary: `The rider picked up the order ${waited}s ago and is within the transit estimate (${threshold}s including grace).`,
    }, evidence);
  }

  // DELIVERED
  const deliveredAt = order.delivered_at ?? order.updated_at;
  const elapsed = seconds(deliveredAt - order.created_at);
  const threshold =
    DELAY_THRESHOLDS.prepareSeconds +
    DELAY_THRESHOLDS.dispatchSeconds +
    DELAY_THRESHOLDS.pickupSeconds +
    travelSeconds +
    config.etaBufferSeconds +
    DELAY_THRESHOLDS.deliveredGraceSeconds;
  const overdue = elapsed - threshold;

  if (overdue > 0) {
    return make({
      delayed: true,
      reason: 'DELIVERED_LATE',
      stage: 'delivered',
      delay_seconds: overdue,
      waited_seconds: elapsed,
      threshold_seconds: threshold,
      summary: `Order was delivered after ${elapsed}s, ${overdue}s beyond the ${threshold}s end-to-end allowance.`,
    }, { delivered_at: iso(deliveredAt) });
  }

  return make({
    delayed: false,
    reason: 'ON_TIME',
    stage: 'delivered',
    delay_seconds: 0,
    waited_seconds: elapsed,
    threshold_seconds: threshold,
    summary: `Order was delivered in ${elapsed}s, within the ${threshold}s end-to-end allowance.`,
  }, { delivered_at: iso(deliveredAt) });
}
