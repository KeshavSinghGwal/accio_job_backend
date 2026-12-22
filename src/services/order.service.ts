import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { immediate, parseJson } from '../db/database.js';
import type { AuthUser } from '../lib/auth-types.js';
import { conflict, forbidden, notFound, validationError } from '../lib/errors.js';
import { iso, newId, nowMs } from '../lib/ids.js';
import { paiseToRupees, rupeesToPaise } from '../lib/money.js';
import type { LocationStore } from '../location/location-store.js';
import type { DispatchEngine } from './dispatch.engine.js';
import { hashOrderInput, parseCreateOrderBody } from './order-input.js';
import type { AssignmentRow, OfferRow, OrderRow, OrderStatus, StoredOrderItem } from './order-types.js';
import { buildOrderView, getOrderRow, type OrderView } from './presenters.js';
import { computeSurge } from './surge.service.js';
import type { TrackingService } from './tracking.service.js';

interface RestaurantRow {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

interface MenuItemRow {
  id: string;
  restaurant_id: string;
  name: string;
  price_paise: number;
  available: number;
}

interface IdempotencyRow {
  user_id: string;
  key: string;
  request_hash: string;
  status_code: number;
  response_json: string;
  created_at: number;
}

export interface CreateOrderResult {
  order: OrderView;
  replayed: boolean;
}

export interface OrderEventView {
  id: number;
  type: string;
  data: Record<string, unknown>;
  created_at: string;
}

const CANCELLABLE_BY_CUSTOMER: OrderStatus[] = ['PAYMENT_PENDING', 'PLACED', 'ACCEPTED'];
const CANCELLABLE_BY_ADMIN: OrderStatus[] = ['PAYMENT_PENDING', 'PLACED', 'ACCEPTED', 'READY'];

/**
 * Order lifecycle and the PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 * state machine. Payment is what promotes PAYMENT_PENDING to PLACED; nothing
 * else can skip that step.
 */
export class OrderService {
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

  // ---------------------------------------------------------------------------
  // Create (idempotent)
  // ---------------------------------------------------------------------------

  createOrder(actor: AuthUser, idempotencyKey: string, rawBody: unknown): CreateOrderResult {
    const input = parseCreateOrderBody(rawBody);
    const requestHash = hashOrderInput(input);

    // Replays do not need a fresh quote; return the originally stored response.
    const existingKey = this.db
      .prepare('SELECT * FROM idempotency_keys WHERE user_id = ? AND key = ?')
      .get(actor.id, idempotencyKey) as IdempotencyRow | undefined;
    if (existingKey) return this.resolveIdempotentReplay(existingKey, requestHash);

    const restaurant = this.db
      .prepare('SELECT id, name, lat, lng FROM restaurants WHERE id = ?')
      .get(input.restaurant_id) as RestaurantRow | undefined;
    if (!restaurant) throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found');

    const storedItems: StoredOrderItem[] = input.items.map((item, index) => {
      let name: string;
      let unitPricePaise: number;
      let menuItemId: string | null = null;

      if (item.menu_item_id) {
        const menuItem = this.db
          .prepare('SELECT * FROM menu_items WHERE id = ? AND restaurant_id = ?')
          .get(item.menu_item_id, restaurant.id) as MenuItemRow | undefined;

        if (menuItem) {
          if (menuItem.available !== 1) {
            throw validationError(`Item "${menuItem.name}" is unavailable`, [
              { path: `items.${index}.menu_item_id`, message: 'Item is unavailable', code: 'custom' },
            ]);
          }
          name = menuItem.name;
          unitPricePaise = menuItem.price_paise;
          menuItemId = menuItem.id;
        } else if (item.name && item.unit_price !== null) {
          // Inline catalog fallback for callers that do not use the menu table.
          name = item.name;
          unitPricePaise = rupeesToPaise(item.unit_price);
          menuItemId = item.menu_item_id;
        } else {
          throw validationError('Menu item was not found for this restaurant', [
            { path: `items.${index}.menu_item_id`, message: 'Unknown menu item', code: 'custom' },
          ]);
        }
      } else {
        if (!item.name || item.unit_price === null) {
          throw validationError('Each item needs either menu_item_id or both name and price', [
            { path: `items.${index}`, message: 'Provide menu_item_id, or name and price', code: 'custom' },
          ]);
        }
        name = item.name;
        unitPricePaise = rupeesToPaise(item.unit_price);
      }

      if (unitPricePaise < 1) {
        throw validationError('Item price must be at least 0.01', [
          { path: `items.${index}.unit_price`, message: 'Price is too small', code: 'custom' },
        ]);
      }

      return {
        menu_item_id: menuItemId,
        name,
        quantity: item.quantity,
        unit_price_paise: unitPricePaise,
        line_total_paise: unitPricePaise * item.quantity,
      };
    });

    const subtotalPaise = storedItems.reduce((sum, item) => sum + item.line_total_paise, 0);

    const now = nowMs();
    const surge = computeSurge(this.db, this.locations, this.config, input.delivery.lat, input.delivery.lng, now);
    const deliveryFeePaise = Math.round(this.config.baseDeliveryFeePaise * surge.multiplier);
    const totalPaise = subtotalPaise + deliveryFeePaise;
    const orderId = newId('ord');

    let result: CreateOrderResult | null = null;

    immediate(this.db, () => {
      // Re-check inside the write lock. This is what makes two simultaneous
      // requests with the same Idempotency-Key return one order.
      const raced = this.db
        .prepare('SELECT * FROM idempotency_keys WHERE user_id = ? AND key = ?')
        .get(actor.id, idempotencyKey) as IdempotencyRow | undefined;
      if (raced) {
        result = this.resolveIdempotentReplay(raced, requestHash);
        return;
      }

      this.db
        .prepare(
          `INSERT INTO orders (
             id, customer_id, restaurant_id, status, subtotal_paise, delivery_fee_paise, total_paise,
             surge_multiplier, currency, items_json, delivery_lat, delivery_lng, delivery_address,
             payment_status, created_at, updated_at
           ) VALUES (?, ?, ?, 'PAYMENT_PENDING', ?, ?, ?, ?, 'INR', ?, ?, ?, ?, 'PENDING', ?, ?)`,
        )
        .run(
          orderId,
          actor.id,
          restaurant.id,
          subtotalPaise,
          deliveryFeePaise,
          totalPaise,
          surge.multiplier,
          JSON.stringify(storedItems),
          input.delivery.lat,
          input.delivery.lng,
          input.delivery.address,
          now,
          now,
        );

      this.addEvent(orderId, 'ORDER_CREATED', {
        total_paise: totalPaise,
        item_count: storedItems.length,
        surge_multiplier: surge.multiplier,
      }, now);

      const row = getOrderRow(this.db, orderId)!;
      const view = buildOrderView(this.db, this.locations, this.config, row, now);

      this.db
        .prepare(
          `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, response_json, created_at)
           VALUES (?, ?, ?, 201, ?, ?)`,
        )
        .run(actor.id, idempotencyKey, requestHash, JSON.stringify(view), now);

      result = { order: view, replayed: false };
    });

    return result!;
  }

  private resolveIdempotentReplay(existing: IdempotencyRow, requestHash: string): CreateOrderResult {
    if (existing.request_hash !== requestHash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    return { order: JSON.parse(existing.response_json) as OrderView, replayed: true };
  }

  // ---------------------------------------------------------------------------
  // State transitions
  // ---------------------------------------------------------------------------

  updateStatus(actor: AuthUser, orderId: string, targetInput: string, reasonInput?: string): OrderView {
    const target = targetInput as OrderStatus;
    const now = nowMs();
    let previousStatus: OrderStatus | null = null;

    immediate(this.db, () => {
      const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
      if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found');

      this.assertActorCanRequest(actor, order, target);

      if (target === 'PAYMENT_PENDING' || target === 'PLACED') {
        throw conflict('ILLEGAL_TRANSITION', `${target} is controlled by the payment flow, not this endpoint`, {
          from: order.status,
          to: target,
        });
      }

      const legalFrom: Record<string, OrderStatus[]> = {
        ACCEPTED: ['PLACED'],
        READY: ['ACCEPTED'],
        PICKED_UP: ['READY'],
        DELIVERED: ['PICKED_UP'],
        CANCELLED: ['PAYMENT_PENDING', 'PLACED', 'ACCEPTED', 'READY'],
      };
      const allowed = legalFrom[target] ?? [];
      if (!allowed.includes(order.status)) {
        throw conflict('ILLEGAL_TRANSITION', `Order cannot move from ${order.status} to ${target}`, {
          from: order.status,
          to: target,
        });
      }

      if (target === 'CANCELLED') {
        if (actor.role === 'customer' && !CANCELLABLE_BY_CUSTOMER.includes(order.status)) {
          throw conflict('ILLEGAL_TRANSITION', 'A customer can only cancel before the order is READY', {
            from: order.status,
            to: target,
          });
        }
        if (actor.role === 'restaurant' && order.status !== 'PLACED') {
          throw conflict('ILLEGAL_TRANSITION', 'A restaurant can only cancel an order while it is PLACED', {
            from: order.status,
            to: target,
          });
        }
        if (actor.role === 'admin' && !CANCELLABLE_BY_ADMIN.includes(order.status)) {
          throw conflict('ILLEGAL_TRANSITION', `An order cannot be cancelled once it is ${order.status}`, {
            from: order.status,
            to: target,
          });
        }
      }

      const activeAssignment = this.db
        .prepare("SELECT * FROM assignments WHERE order_id = ? AND status = 'ACTIVE'")
        .get(orderId) as AssignmentRow | undefined;

      if ((target === 'PICKED_UP' || target === 'DELIVERED') && (!activeAssignment || activeAssignment.rider_id !== actor.id)) {
        throw forbidden('Only the rider assigned to this order can update it');
      }

      previousStatus = order.status;

      switch (target) {
        case 'ACCEPTED': {
          this.db
            .prepare("UPDATE orders SET status = 'ACCEPTED', accepted_at = ?, updated_at = ? WHERE id = ?")
            .run(now, now, orderId);
          break;
        }
        case 'READY': {
          this.db
            .prepare("UPDATE orders SET status = 'READY', ready_at = ?, updated_at = ? WHERE id = ?")
            .run(now, now, orderId);
          // Dispatch is a queued job, never work done inside this HTTP request.
          this.dispatch.enqueueDispatch(orderId, now);
          break;
        }
        case 'PICKED_UP': {
          this.db
            .prepare("UPDATE orders SET status = 'PICKED_UP', picked_up_at = ?, updated_at = ? WHERE id = ?")
            .run(now, now, orderId);
          this.db
            .prepare("UPDATE assignments SET picked_up_at = ? WHERE id = ? AND status = 'ACTIVE'")
            .run(now, activeAssignment!.id);
          break;
        }
        case 'DELIVERED': {
          this.db
            .prepare("UPDATE orders SET status = 'DELIVERED', delivered_at = ?, updated_at = ? WHERE id = ?")
            .run(now, now, orderId);
          this.db
            .prepare("UPDATE assignments SET status = 'COMPLETED', delivered_at = ? WHERE id = ? AND status = 'ACTIVE'")
            .run(now, activeAssignment!.id);
          this.releaseCapacity(activeAssignment!.rider_id);
          break;
        }
        case 'CANCELLED': {
          const reason = (reasonInput?.trim() || `cancelled_by_${actor.role}`).slice(0, 300);
          this.db
            .prepare(
              `UPDATE orders
               SET status = 'CANCELLED', cancellation_reason = ?, cancelled_by = ?, cancelled_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(reason, actor.role, now, now, orderId);

          const activeOffers = this.db
            .prepare("SELECT * FROM offers WHERE order_id = ? AND status = 'ACTIVE'")
            .all(orderId) as OfferRow[];
          for (const offer of activeOffers) {
            this.db.prepare("UPDATE offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?").run(now, offer.id);
            this.addEvent(orderId, 'OFFER_CANCELLED', { offer_id: offer.id, rider_id: offer.rider_id, reason }, now);
          }

          if (activeAssignment) {
            this.db
              .prepare("UPDATE assignments SET status = 'CANCELLED', cancelled_at = ? WHERE id = ?")
              .run(now, activeAssignment.id);
            this.releaseCapacity(activeAssignment.rider_id);
            this.addEvent(orderId, 'RIDER_UNASSIGNED', {
              rider_id: activeAssignment.rider_id,
              assignment_id: activeAssignment.id,
              reason,
            }, now);
          }
          break;
        }
      }

      this.addEvent(orderId, 'STATUS_CHANGED', {
        from: order.status,
        to: target,
        by: actor.role,
        actor_id: actor.id,
        ...(target === 'CANCELLED' ? { reason: reasonInput?.trim() || `cancelled_by_${actor.role}` } : {}),
      }, now);
    });

    if (previousStatus) {
      this.tracking.publishOrder(orderId, 'order.status', { previous_status: previousStatus });
    }

    return this.getOrder(actor, orderId);
  }

  private assertActorCanRequest(actor: AuthUser, order: OrderRow, target: string): void {
    if (target === 'ACCEPTED' || target === 'READY') {
      if (actor.role === 'admin') return;
      if (actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
      if (actor.role === 'restaurant') throw forbidden('This order belongs to another restaurant');
      throw forbidden('Only the restaurant that owns the order can accept it or mark it ready');
    }

    if (target === 'PICKED_UP' || target === 'DELIVERED') {
      if (actor.role !== 'rider') throw forbidden('Only the assigned rider can pick up or deliver an order');
      return;
    }

    if (target === 'CANCELLED') {
      if (actor.role === 'admin') return;
      if (actor.role === 'customer') {
        if (order.customer_id !== actor.id) throw forbidden('This order belongs to another customer');
        return;
      }
      if (actor.role === 'restaurant') {
        if (order.restaurant_id !== actor.id) throw forbidden('This order belongs to another restaurant');
        return;
      }
      throw forbidden('Riders cannot cancel orders');
    }

    // Payment-controlled statuses still need a sensible ownership error first.
    if (actor.role === 'customer' && order.customer_id !== actor.id) throw forbidden();
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) throw forbidden();
    if (actor.role === 'rider' && order.assigned_rider_id !== actor.id) throw forbidden();
  }

  private releaseCapacity(riderId: string): void {
    this.db.prepare('UPDATE riders SET active_load = active_load - 1 WHERE id = ? AND active_load > 0').run(riderId);
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  getOrder(actor: AuthUser, orderId: string): OrderView {
    const order = getOrderRow(this.db, orderId);
    if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found');
    if (!this.canView(actor, order)) {
      throw forbidden('You do not have access to this order');
    }
    return buildOrderView(this.db, this.locations, this.config, order);
  }

  canView(actor: AuthUser, order: OrderRow): boolean {
    if (actor.role === 'admin') return true;
    if (actor.role === 'customer') return order.customer_id === actor.id;
    if (actor.role === 'restaurant') return order.restaurant_id === actor.id;
    if (order.assigned_rider_id === actor.id) return true;

    const offer = this.db
      .prepare("SELECT id FROM offers WHERE order_id = ? AND rider_id = ? AND status = 'ACTIVE'")
      .get(order.id, actor.id);
    return Boolean(offer);
  }

  getTimeline(actor: AuthUser, orderId: string): OrderEventView[] {
    const order = getOrderRow(this.db, orderId);
    if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found');
    if (!this.canView(actor, order)) throw forbidden('You do not have access to this order');

    const rows = this.db
      .prepare('SELECT id, type, data_json, created_at FROM order_events WHERE order_id = ? ORDER BY id ASC')
      .all(orderId) as Array<{ id: number; type: string; data_json: string; created_at: number }>;

    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      data: parseJson<Record<string, unknown>>(row.data_json, {}),
      created_at: iso(row.created_at)!,
    }));
  }

  listOrders(actor: AuthUser, options: { status?: OrderStatus; limit: number }): OrderView[] {
    const where: string[] = [];
    const params: unknown[] = [];

    if (actor.role === 'customer') {
      where.push('customer_id = ?');
      params.push(actor.id);
    } else if (actor.role === 'restaurant') {
      where.push('restaurant_id = ?');
      params.push(actor.id);
    } else if (actor.role === 'rider') {
      where.push('assigned_rider_id = ?');
      params.push(actor.id);
    }

    if (options.status) {
      where.push('status = ?');
      params.push(options.status);
    }

    const sql = `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY created_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, options.limit) as OrderRow[];

    return rows.map((row) => buildOrderView(this.db, this.locations, this.config, row));
  }

  private addEvent(orderId: string, type: string, data: Record<string, unknown>, now: number): void {
    this.db
      .prepare('INSERT INTO order_events (order_id, type, data_json, created_at) VALUES (?, ?, ?, ?)')
      .run(orderId, type, JSON.stringify(data), now);
  }
}
