import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { immediate } from '../db/database.js';
import { AppError, conflict, notFound, parseInput } from '../lib/errors.js';
import { rupeesToPaise } from '../lib/money.js';
import { verifyWebhookSignature } from '../lib/webhook-signature.js';
import type { OrderRow } from './order-types.js';
import type { TrackingService } from './tracking.service.js';

const numberish = z.preprocess((value) => {
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return value;
}, z.number().finite());

const webhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().min(1).max(100),
    amount: numberish.pipe(z.number().min(0)),
  }),
});

export interface WebhookResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

/**
 * Signed mock payment webhook. Signature verification happens before any
 * database work; replay protection and "place the order" happen in one
 * transaction keyed by the provider event id.
 */
export class PaymentService {
  private readonly db: Db;
  private readonly config: Config;
  private readonly tracking: TrackingService;

  constructor(db: Db, config: Config, tracking: TrackingService) {
    this.db = db;
    this.config = config;
    this.tracking = tracking;
  }

  handleWebhook(rawBody: string, signatureHeader: string | undefined): WebhookResponse {
    const verification = verifyWebhookSignature(this.config.webhookSecret, signatureHeader, rawBody, {
      toleranceSeconds: this.config.webhookToleranceSeconds,
    });

    if (!verification.ok) {
      const message =
        verification.reason === 'timestamp_out_of_range'
          ? 'Webhook timestamp is outside the allowed tolerance'
          : 'Webhook signature is missing or invalid';
      throw new AppError(401, 'INVALID_SIGNATURE', message, { details: { reason: verification.reason } });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
    }

    const event = parseInput(webhookSchema, parsedJson, 'Webhook payload is invalid');
    const payloadHash = createHash('sha256').update(rawBody).digest('hex');
    const now = Date.now();

    let response: WebhookResponse = {
      statusCode: 200,
      body: { received: true, event_id: event.id, type: event.type, order_id: event.data.order_id },
    };
    let publishOrderId: string | null = null;
    let publishPrevious: string | null = null;

    immediate(this.db, () => {
      const seen = this.db.prepare('SELECT * FROM webhook_events WHERE event_id = ?').get(event.id) as
        | { event_id: string; payload_hash: string; outcome: string }
        | undefined;

      if (seen) {
        if (seen.payload_hash !== payloadHash) {
          throw conflict('WEBHOOK_EVENT_ID_REUSED', 'This event id was already processed with a different payload');
        }
        response.body = {
          received: true,
          duplicate: true,
          event_id: event.id,
          type: event.type,
          order_id: event.data.order_id,
          outcome: seen.outcome,
        };
        return;
      }

      const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(event.data.order_id) as OrderRow | undefined;
      if (!order) throw notFound('ORDER_NOT_FOUND', 'Order referenced by the webhook does not exist');

      const recordEvent = (outcome: string) => {
        this.db
          .prepare(
            'INSERT INTO webhook_events (event_id, type, order_id, payload_hash, outcome, received_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(event.id, event.type, order.id, payloadHash, outcome, now);
      };

      if (event.type === 'payment.failed') {
        if (order.status === 'PAYMENT_PENDING') {
          this.db
            .prepare(
              `UPDATE orders
               SET status = 'CANCELLED', payment_status = 'FAILED', cancellation_reason = 'PAYMENT_FAILED',
                   cancelled_by = 'payment_provider', cancelled_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(now, now, order.id);
          this.addOrderEvent(order.id, 'PAYMENT_FAILED', { event_id: event.id }, now);
          this.addOrderEvent(
            order.id,
            'STATUS_CHANGED',
            { from: 'PAYMENT_PENDING', to: 'CANCELLED', by: 'payment_provider', reason: 'PAYMENT_FAILED' },
            now,
          );
          recordEvent('payment_failed');
          publishOrderId = order.id;
          publishPrevious = 'PAYMENT_PENDING';
          response.body = { ...response.body, status: 'CANCELLED', outcome: 'payment_failed' };
        } else {
          recordEvent('ignored_failed');
          response.body = { ...response.body, status: order.status, ignored: true };
        }
        return;
      }

      if (event.type !== 'payment.succeeded') {
        recordEvent('ignored_event_type');
        response.body = { ...response.body, ignored: true, outcome: 'ignored_event_type' };
        return;
      }

      const amountPaise = rupeesToPaise(event.data.amount);
      if (amountPaise !== order.total_paise) {
        throw new AppError(422, 'PAYMENT_AMOUNT_MISMATCH', 'Paid amount does not match the order total', {
          details: { expected: order.total_paise / 100, received: amountPaise / 100, currency: order.currency },
        });
      }

      if (order.payment_status === 'SUCCEEDED') {
        // A different valid event for an already-paid order is a no-op. The
        // payment stays unique per order, so the order is never placed twice.
        recordEvent('already_paid');
        response.body = { ...response.body, duplicate: true, outcome: 'already_paid', status: order.status };
        return;
      }

      if (order.status !== 'PAYMENT_PENDING') {
        // Payment arrived after the customer or restaurant cancelled. Accept
        // the webhook so the provider stops retrying, but never revive the order.
        recordEvent(`ignored_${order.status.toLowerCase()}`);
        response.body = {
          ...response.body,
          ignored: true,
          outcome: `ignored_${order.status.toLowerCase()}`,
          status: order.status,
        };
        return;
      }

      this.db
        .prepare(
          `UPDATE orders
           SET status = 'PLACED', payment_status = 'SUCCEEDED', updated_at = ?
           WHERE id = ? AND status = 'PAYMENT_PENDING'`,
        )
        .run(now, order.id);

      this.db
        .prepare(
          `INSERT INTO payments (event_id, order_id, amount_paise, currency, status, created_at)
           VALUES (?, ?, ?, ?, 'SUCCEEDED', ?)`,
        )
        .run(event.id, order.id, amountPaise, order.currency, now);

      this.addOrderEvent(order.id, 'PAYMENT_SUCCEEDED', {
        event_id: event.id,
        amount_paise: amountPaise,
        provider: 'mock',
      }, now);
      this.addOrderEvent(
        order.id,
        'STATUS_CHANGED',
        { from: 'PAYMENT_PENDING', to: 'PLACED', by: 'payment_provider', actor_id: 'system' },
        now,
      );

      recordEvent('placed');
      publishOrderId = order.id;
      publishPrevious = 'PAYMENT_PENDING';
      response.body = { ...response.body, status: 'PLACED', outcome: 'placed' };
    });

    if (publishOrderId) {
      this.tracking.publishOrder(publishOrderId, 'order.status', { previous_status: publishPrevious });
    }

    return response;
  }

  private addOrderEvent(orderId: string, type: string, data: Record<string, unknown>, now: number): void {
    this.db
      .prepare('INSERT INTO order_events (order_id, type, data_json, created_at) VALUES (?, ?, ?, ?)')
      .run(orderId, type, JSON.stringify(data), now);
  }
}
