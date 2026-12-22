import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import type { AppServices } from '../src/context.js';
import type { OrderView } from '../src/services/presenters.js';
import { buildSignatureHeader } from '../src/lib/webhook-signature.js';

export interface TestApp {
  app: FastifyInstance;
  services: AppServices;
  config: Config;
  dir: string;
  close: () => Promise<void>;
}

export interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

export interface EvalActors {
  riders: Array<Actor & { capacity: number }>;
  restaurants: Actor[];
  customers: Actor[];
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
  headers: Record<string, string | string[] | undefined>;
}

export async function createTestApp(overrides: Partial<Config> = {}): Promise<TestApp> {
  const dir = mkdtempSync(join(tmpdir(), 'tomato-live-test-'));
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_PATH: join(dir, 'test.db'),
    JWT_SECRET: 'test-jwt-secret',
    ADMIN_EMAIL: 'admin@test.local',
    ADMIN_PASSWORD: 'Admin@12345!',
    ENABLE_EVAL_HOOKS: 'true',
    WEBHOOK_SECRET: 'whsec_test_secret',
    RATE_LIMIT_DISABLED: 'true',
    OFFER_TIMEOUT_MS: '5000',
    DISPATCH_RETRY_MS: '40',
    OFFLINE_AFTER_MS: '10000',
    PRESENCE_SWEEP_MS: '100',
    LOCATION_FLUSH_MS: '20',
    BATCH_PICKUP_RADIUS_KM: '3',
    BATCH_DROPOFF_RADIUS_KM: '5',
  };
  const config = { ...loadConfig(env), ...overrides };
  const { app, services } = await buildApp(config);

  return {
    app,
    services,
    config,
    dir,
    close: async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function api<T = any>(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  options: {
    token?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResponse<T>> {
  const response = await app.inject({
    method,
    url,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined || options.rawBody !== undefined
        ? { 'content-type': 'application/json' }
        : {}),
      ...options.headers,
    },
    ...(options.rawBody !== undefined ? { payload: options.rawBody } : options.body !== undefined ? { payload: options.body } : {}),
  });

  let body: T;
  try {
    body = JSON.parse(response.body) as T;
  } catch {
    body = response.body as unknown as T;
  }

  return { status: response.statusCode, body, headers: response.headers };
}

export async function createActors(
  test: TestApp,
  input: { riders: number; restaurants: number; customers: number; rider_capacity?: number },
): Promise<EvalActors> {
  const response = await api<EvalActors>(test.app, 'POST', '/api/eval/actors', {
    body: {
      riders: input.riders,
      restaurants: input.restaurants,
      customers: input.customers,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: input.rider_capacity ?? 2,
    },
  });
  if (response.status !== 201) throw new Error(`eval actors failed: ${response.status} ${JSON.stringify(response.body)}`);
  return response.body;
}

export function orderBody(restaurantId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    restaurant_id: restaurantId,
    items: [{ name: 'Paneer Bowl', price: 249, quantity: 2 }],
    delivery: { lat: 12.9725, lng: 77.5955, address: '12 MG Road' },
    ...overrides,
  };
}

export async function createOrder(
  test: TestApp,
  customerToken: string,
  restaurantId: string,
  options: { key?: string; body?: Record<string, unknown> } = {},
): Promise<OrderView> {
  const response = await api<OrderView>(test.app, 'POST', '/api/orders', {
    token: customerToken,
    headers: { 'idempotency-key': options.key ?? randomBytes(8).toString('hex') },
    body: options.body ?? orderBody(restaurantId),
  });
  if (response.status !== 201) throw new Error(`create order failed: ${response.status} ${JSON.stringify(response.body)}`);
  return response.body;
}

export function signedWebhook(
  test: TestApp,
  event: { id: string; type: string; data: { order_id: string; amount: number } },
  timestamp = Math.floor(Date.now() / 1000),
): { raw: string; signature: string } {
  const raw = JSON.stringify(event);
  return {
    raw,
    signature: buildSignatureHeader(test.config.webhookSecret, timestamp, raw),
  };
}

export async function sendWebhook(
  test: TestApp,
  event: { id: string; type: string; data: { order_id: string; amount: number } },
  options: { signature?: string; timestamp?: number } = {},
): Promise<ApiResponse> {
  const signed = signedWebhook(test, event, options.timestamp);
  return api(test.app, 'POST', '/api/payments/webhook', {
    rawBody: signed.raw,
    headers: { 'x-signature': options.signature ?? signed.signature },
  });
}

export async function payOrder(test: TestApp, order: OrderView): Promise<ApiResponse> {
  return sendWebhook(test, {
    id: `evt_${randomBytes(6).toString('hex')}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
}

export async function paidOrder(
  test: TestApp,
  customerToken: string,
  restaurantId: string,
  options: { key?: string } = {},
): Promise<OrderView> {
  const order = await createOrder(test, customerToken, restaurantId, options);
  const payment = await payOrder(test, order);
  if (payment.status !== 200) throw new Error(`payment failed: ${payment.status} ${JSON.stringify(payment.body)}`);
  return (await api<OrderView>(test.app, 'GET', `/api/orders/${order.id}`, { token: customerToken })).body;
}

export async function setStatus(
  test: TestApp,
  token: string,
  orderId: string,
  status: string,
  reason?: string,
): Promise<ApiResponse<OrderView>> {
  return api<OrderView>(test.app, 'POST', `/api/orders/${orderId}/status`, {
    token,
    body: { status, ...(reason ? { reason } : {}) },
  });
}

export async function makeReady(
  test: TestApp,
  restaurantToken: string,
  orderId: string,
): Promise<OrderView> {
  const accepted = await setStatus(test, restaurantToken, orderId, 'ACCEPTED');
  if (accepted.status !== 200) throw new Error(`accept failed: ${JSON.stringify(accepted.body)}`);
  const ready = await setStatus(test, restaurantToken, orderId, 'READY');
  if (ready.status !== 200) throw new Error(`ready failed: ${JSON.stringify(ready.body)}`);
  return ready.body;
}

export async function pingRider(
  test: TestApp,
  rider: Actor,
  lat: number,
  lng: number,
  extra: { heading?: number; accuracy_m?: number } = {},
): Promise<ApiResponse> {
  return api(test.app, 'POST', `/api/riders/${rider.id}/location`, {
    token: rider.token,
    body: { lat, lng, ...extra },
  });
}

export async function riderOffers(test: TestApp, rider: Actor): Promise<Array<{ offer_id: string; order_id: string }>> {
  const response = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(
    test.app,
    'GET',
    `/api/riders/${rider.id}/offers`,
    { token: rider.token },
  );
  return response.body.offers ?? [];
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 6_000;
  const intervalMs = options.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Timed out waiting for ${options.label ?? 'condition'}${lastError ? `: ${String(lastError)}` : ''}`);
}

export async function waitForOffer(
  test: TestApp,
  riders: Actor[],
  orderId?: string,
  options: { timeoutMs?: number; excludeOfferIds?: Set<string> } = {},
): Promise<{ rider: Actor; offer_id: string; order_id: string }> {
  return waitFor(
    async () => {
      for (const rider of riders) {
        const offers = await riderOffers(test, rider);
        const offer = offers.find(
          (candidate) =>
            (!orderId || candidate.order_id === orderId) &&
            !options.excludeOfferIds?.has(candidate.offer_id),
        );
        if (offer) return { rider, ...offer };
      }
      return null;
    },
    { timeoutMs: options.timeoutMs ?? 5_000, label: `offer${orderId ? ` for ${orderId}` : ''}` },
  );
}

export async function acceptOffer(
  test: TestApp,
  rider: Actor,
  offerId: string,
): Promise<ApiResponse> {
  return api(test.app, 'POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, {
    token: rider.token,
    body: {},
  });
}

export async function loginAdmin(test: TestApp): Promise<string> {
  const response = await api<{ token: string }>(test.app, 'POST', '/api/auth/login', {
    body: { email: test.config.adminEmail, password: test.config.adminPassword },
  });
  if (response.status !== 200) throw new Error(`admin login failed: ${JSON.stringify(response.body)}`);
  return response.body.token;
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
