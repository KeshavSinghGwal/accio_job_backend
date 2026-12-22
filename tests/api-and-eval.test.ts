import { afterEach, describe, expect, it } from 'vitest';
import {
  api,
  createActors,
  createOrder,
  createTestApp,
  makeReady,
  paidOrder,
  sendWebhook,
  waitForOffer,
  type TestApp,
} from './helpers.js';
import { TokenBucketLimiter } from '../src/lib/rate-limit.js';

let test: TestApp | null = null;

afterEach(async () => {
  await test?.close();
  test = null;
});

describe('eval actors hook', () => {
  it('returns the exact rider, restaurant and customer arrays with working tokens', async () => {
    test = await createTestApp();
    const response = await api(test.app, 'POST', '/api/eval/actors', {
      body: {
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 3,
      },
    });

    expect(response.status).toBe(201);
    expect(Object.keys(response.body).sort()).toEqual(['customers', 'restaurants', 'riders']);

    expect(response.body.riders).toHaveLength(2);
    for (const rider of response.body.riders) {
      expect(Object.keys(rider).sort()).toEqual(['capacity', 'id', 'token']);
      expect(rider.capacity).toBe(3);
      expect(rider.id).toMatch(/^rid_/);

      const me = await api(test.app, 'GET', '/api/auth/me', { token: rider.token });
      expect(me.status).toBe(200);
      expect(me.body.user.id).toBe(rider.id);
      expect(me.body.user.role).toBe('rider');
      expect(me.body.user.rider.capacity).toBe(3);

      const offers = await api(test.app, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
      expect(offers.status).toBe(200);
      expect(offers.body).toEqual({ offers: [] });
    }

    expect(response.body.restaurants).toHaveLength(1);
    expect(Object.keys(response.body.restaurants[0]).sort()).toEqual(['id', 'token']);
    const restaurantMe = await api(test.app, 'GET', '/api/auth/me', { token: response.body.restaurants[0].token });
    expect(restaurantMe.body.user.role).toBe('restaurant');

    expect(response.body.customers).toHaveLength(2);
    for (const customer of response.body.customers) {
      expect(Object.keys(customer).sort()).toEqual(['id', 'token']);
      const me = await api(test.app, 'GET', '/api/auth/me', { token: customer.token });
      expect(me.body.user.role).toBe('customer');
    }

    // The hook really creates dispatchable riders: a READY order gets an offer.
    const order = await paidOrder(test, response.body.customers[0].token, response.body.restaurants[0].id);
    await makeReady(test, response.body.restaurants[0].token, order.id);
    const offer = await waitForOffer(test, response.body.riders, order.id);
    expect(response.body.riders.map((rider: { id: string }) => rider.id)).toContain(offer.rider.id);
  });

  it('can be disabled with ENABLE_EVAL_HOOKS=false', async () => {
    test = await createTestApp({ enableEvalHooks: false });
    const response = await api(test.app, 'POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
    });
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('EVAL_DISABLED');
  });

  it('validates the actor request', async () => {
    test = await createTestApp();
    const response = await api(test.app, 'POST', '/api/eval/actors', {
      body: { riders: -1, restaurants: 1, customers: 1, rider_capacity: 0 },
    });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('auth details', () => {
  it('registers restaurants and riders with profiles, rejects duplicates and bad passwords', async () => {
    test = await createTestApp();

    const rider = await api(test.app, 'POST', '/api/auth/register', {
      body: { email: 'Rider@Example.com', password: 'password123', name: 'Ravi', role: 'rider', capacity: 3 },
    });
    expect(rider.status).toBe(201);
    expect(rider.body.user.email).toBe('rider@example.com');
    expect(rider.body.user.rider).toEqual({ capacity: 3, active_load: 0, online: false });

    const restaurant = await api(test.app, 'POST', '/api/auth/register', {
      body: {
        email: 'kitchen@example.com',
        password: 'password123',
        name: 'Kitchen',
        role: 'restaurant',
        restaurant: { name: 'Kitchen Corner', lat: 12.98, lng: 77.6 },
      },
    });
    expect(restaurant.status).toBe(201);
    expect(restaurant.body.user.restaurant).toEqual({ name: 'Kitchen Corner', lat: 12.98, lng: 77.6 });

    const duplicate = await api(test.app, 'POST', '/api/auth/register', {
      body: { email: 'rider@example.com', password: 'password123', name: 'Copycat' },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('EMAIL_TAKEN');

    const weak = await api(test.app, 'POST', '/api/auth/register', {
      body: { email: 'weak@example.com', password: 'short', name: 'Weak' },
    });
    expect(weak.status).toBe(422);

    const badPassword = await api(test.app, 'POST', '/api/auth/login', {
      body: { email: 'rider@example.com', password: 'wrong-password' },
    });
    expect(badPassword.status).toBe(401);
    expect(badPassword.body.error.code).toBe('INVALID_CREDENTIALS');

    const unknown = await api(test.app, 'POST', '/api/auth/login', {
      body: { email: 'nobody@example.com', password: 'password123' },
    });
    expect(unknown.status).toBe(401);

    const garbageToken = await api(test.app, 'GET', '/api/auth/me', { token: 'not-a-jwt' });
    expect(garbageToken.status).toBe(401);
    expect(garbageToken.body.error.code).toBe('INVALID_TOKEN');
  });
});

describe('payments edge cases', () => {
  it('cancels a pending order on payment.failed and ignores a later success', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const order = await createOrder(test, actors.customers[0].token, actors.restaurants[0].id);

    const failed = await sendWebhook(test, {
      id: 'evt_failed_once',
      type: 'payment.failed',
      data: { order_id: order.id, amount: order.total },
    });
    expect(failed.status).toBe(200);
    expect(failed.body.outcome).toBe('payment_failed');

    const view = await api(test.app, 'GET', `/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect(view.body.status).toBe('CANCELLED');
    expect(view.body.payment_status).toBe('FAILED');
    expect(view.body.cancellation.reason).toBe('PAYMENT_FAILED');

    const lateSuccess = await sendWebhook(test, {
      id: 'evt_late_success',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    expect(lateSuccess.status).toBe(200);
    expect(lateSuccess.body.ignored).toBe(true);
    expect(lateSuccess.body.status).toBe('CANCELLED');

    const stillCancelled = await api(test.app, 'GET', `/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect(stillCancelled.body.status).toBe('CANCELLED');
  });

  it('rejects a replayed event id with a different payload and an unsigned request', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const order = await createOrder(test, actors.customers[0].token, actors.restaurants[0].id);

    const event = {
      id: 'evt_reused',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    };
    const first = await sendWebhook(test, event);
    expect(first.status).toBe(200);

    const tampered = await sendWebhook(test, { ...event, type: 'payment.failed' });
    expect(tampered.status).toBe(409);
    expect(tampered.body.error.code).toBe('WEBHOOK_EVENT_ID_REUSED');

    const unsigned = await api(test.app, 'POST', '/api/payments/webhook', { rawBody: JSON.stringify(event) });
    expect(unsigned.status).toBe(401);
    expect(unsigned.body.error.code).toBe('INVALID_SIGNATURE');

    const malformed = await api(test.app, 'POST', '/api/payments/webhook', {
      rawBody: '{"id":',
      headers: { 'x-signature': 't=1,v1=deadbeef' },
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('INVALID_JSON');
  });
});

describe('docs, health and errors', () => {
  it('serves Swagger UI and an OpenAPI document that covers the contract', async () => {
    test = await createTestApp();
    const ui = await api(test.app, 'GET', '/docs');
    expect(ui.status).toBe(200);
    expect(String(ui.body)).toContain('swagger');

    const docs = await api(test.app, 'GET', '/docs/json');
    expect(docs.status).toBe(200);
    expect(docs.body.openapi).toBe('3.0.3');
    for (const path of [
      '/api/orders',
      '/api/orders/{id}',
      '/api/orders/{id}/status',
      '/api/orders/{id}/track',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/payments/webhook',
      '/api/eval/actors',
      '/api/support/ask',
    ]) {
      expect(docs.body.paths[path], `OpenAPI is missing ${path}`).toBeTruthy();
    }

    const raw = await api(test.app, 'GET', '/openapi.json');
    expect(raw.status).toBe(200);
    expect(raw.body.info.title).toBe('Tomato Live API');
  });

  it('reports health, queue depth and a consistent envelope for bad input and unknown routes', async () => {
    test = await createTestApp();
    const health = await api(test.app, 'GET', '/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.queue).toEqual({ pending: 0, processing: 0, failed: 0 });

    const missing = await api(test.app, 'GET', '/api/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('ROUTE_NOT_FOUND');
    expect(missing.body.request_id).toBeTruthy();
    expect(missing.headers['x-request-id']).toBe(missing.body.request_id);

    const malformed = await api(test.app, 'POST', '/api/auth/login', {
      rawBody: '{"email":',
      headers: { 'content-type': 'application/json' },
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('INVALID_JSON');
  });

  it('rate limits a burst and refills over time', () => {
    const limiter = new TokenBucketLimiter(false);
    const at = 1_000_000;
    const burst = Array.from({ length: 5 }, () => limiter.consume('client', 3, 60, at));
    expect(burst.map((result) => result.allowed)).toEqual([true, true, true, false, false]);
    expect(burst[3].remaining).toBe(0);
    expect(burst[3].retryAfterSeconds).toBeGreaterThan(0);
    expect(burst[0].limit).toBe(3);

    // 3 requests per 60s means one token every 20s.
    expect(limiter.consume('client', 3, 60, at + 10_000).allowed).toBe(false);
    expect(limiter.consume('client', 3, 60, at + 20_100).allowed).toBe(true);
    expect(limiter.consume('other-client', 3, 60, at).allowed).toBe(true);

    const disabled = new TokenBucketLimiter(true);
    for (let index = 0; index < 10; index += 1) {
      expect(disabled.consume('client', 1, 60, at).allowed).toBe(true);
    }
  });
});
