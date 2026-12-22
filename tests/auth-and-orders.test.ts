import { afterEach, describe, expect, it } from 'vitest';
import {
  api,
  createActors,
  createOrder,
  createTestApp,
  loginAdmin,
  makeReady,
  paidOrder,
  payOrder,
  sendWebhook,
  setStatus,
  waitForOffer,
  acceptOffer,
  type TestApp,
} from './helpers.js';

let test: TestApp | null = null;

afterEach(async () => {
  await test?.close();
  test = null;
});

describe('auth, validation and errors', () => {
  it('registers, logs in, enforces roles and uses one error envelope', async () => {
    test = await createTestApp();
    const registered = await api<{ token: string; user: { id: string; role: string } }>(
      test.app,
      'POST',
      '/api/auth/register',
      {
        body: { email: 'a@example.com', password: 'password123', name: 'Asha' },
      },
    );
    expect(registered.status).toBe(201);
    expect(registered.body.user.role).toBe('customer');

    const login = await api<{ token: string }>(test.app, 'POST', '/api/auth/login', {
      body: { email: 'a@example.com', password: 'password123' },
    });
    expect(login.status).toBe(200);

    const me = await api(test.app, 'GET', '/api/auth/me', { token: login.body.token });
    expect(me.status).toBe(200);

    const unauthenticated = await api(test.app, 'GET', '/api/orders');
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body.error.code).toBe('UNAUTHORIZED');
    expect(unauthenticated.body.request_id).toMatch(/^req_/);

    const missingKey = await api(test.app, 'POST', '/api/orders', {
      token: registered.body.token,
      body: { restaurant_id: 'x', items: [], delivery: { lat: 1, lng: 1 } },
    });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const invalid = await api(test.app, 'POST', '/api/orders', {
      token: registered.body.token,
      headers: { 'idempotency-key': 'validation-key' },
      body: { restaurant_id: 'x', items: [], delivery: { lat: 1, lng: 1 } },
    });
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(invalid.body.error.details)).toBe(true);

    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const wrongRole = await api(test.app, 'POST', '/api/orders', {
      token: actors.riders[0].token,
      headers: { 'idempotency-key': 'rider-order' },
      body: { restaurant_id: actors.restaurants[0].id, items: [{ name: 'x', price: 10 }], delivery: { lat: 12, lng: 77 } },
    });
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.body.error.code).toBe('FORBIDDEN');
  });
});

describe('order creation and idempotency', () => {
  it('returns the original order for a replayed key and rejects a changed body', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    const body = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Paneer Bowl', price: 200, quantity: 2 }],
      delivery: { lat: 12.9725, lng: 77.5955 },
    };

    const first = await api(test.app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': 'same-key' },
      body,
    });
    const second = await api(test.app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': 'same-key' },
      body,
    });

    expect(first.status).toBe(201);
    expect(first.body.status).toBe('PAYMENT_PENDING');
    expect(first.body.total).toBeGreaterThan(400);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers['idempotency-replayed']).toBe('true');

    const changed = await api(test.app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': 'same-key' },
      body: { ...body, items: [{ name: 'Other', price: 10, quantity: 1 }] },
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const count = test.services.db.prepare('SELECT COUNT(*) AS count FROM orders').get() as { count: number };
    expect(count.count).toBe(1);
  });

  it('creates exactly one order for concurrent requests with the same key', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const body = {
      restaurant_id: actors.restaurants[0].id,
      items: [{ name: 'Thali', price: 100, quantity: 1 }],
      delivery: { lat: 12.972, lng: 77.595 },
    };

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        api(test.app, 'POST', '/api/orders', {
          token: actors.customers[0].token,
          headers: { 'idempotency-key': 'concurrent-key' },
          body,
        }),
      ),
    );

    expect(responses.every((response) => response.status === 201)).toBe(true);
    expect(new Set(responses.map((response) => response.body.id)).size).toBe(1);
    const count = test.services.db.prepare('SELECT COUNT(*) AS count FROM orders').get() as { count: number };
    expect(count.count).toBe(1);
  });
});

describe('state machine', () => {
  it('only allows payment -> placed -> accepted -> ready -> picked up -> delivered', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const order = await createOrder(test, customer.token, restaurant.id);
    expect(order.status).toBe('PAYMENT_PENDING');

    const beforePayment = await setStatus(test, restaurant.token, order.id, 'ACCEPTED');
    expect(beforePayment.status).toBe(409);
    expect(beforePayment.body.error.code).toBe('ILLEGAL_TRANSITION');

    const paid = await payOrder(test, order);
    expect(paid.status).toBe(200);
    expect(paid.body.status).toBe('PLACED');

    const customerCannotAccept = await setStatus(test, customer.token, order.id, 'ACCEPTED');
    expect(customerCannotAccept.status).toBe(403);

    const accepted = await setStatus(test, restaurant.token, order.id, 'ACCEPTED');
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');

    const skipped = await setStatus(test, restaurant.token, order.id, 'PICKED_UP');
    expect(skipped.status).toBe(403);

    const ready = await setStatus(test, restaurant.token, order.id, 'READY');
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');

    const offer = await waitForOffer(test, actors.riders, order.id);
    const acceptedOffer = await acceptOffer(test, offer.rider, offer.offer_id);
    expect(acceptedOffer.status).toBe(200);

    const deliverTooEarly = await setStatus(test, rider.token, order.id, 'DELIVERED');
    expect(deliverTooEarly.status).toBe(409);
    expect(deliverTooEarly.body.error.code).toBe('ILLEGAL_TRANSITION');

    const pickedUp = await setStatus(test, rider.token, order.id, 'PICKED_UP');
    expect(pickedUp.status).toBe(200);
    expect(pickedUp.body.status).toBe('PICKED_UP');
    expect(pickedUp.body.eta_seconds).toBeGreaterThan(0);

    const delivered = await setStatus(test, rider.token, order.id, 'DELIVERED');
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');
    expect(delivered.body.eta_seconds).toBe(0);
    expect(delivered.body.rider.active_load).toBe(0);

    const duplicate = await setStatus(test, rider.token, order.id, 'DELIVERED');
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('ILLEGAL_TRANSITION');
  });

  it('applies cancellation rules and releases a rider on admin cancellation', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 2 });
    const [restaurant] = actors.restaurants;
    const [customer, otherCustomer] = actors.customers;
    const [rider] = actors.riders;
    const adminToken = await loginAdmin(test);

    const pending = await createOrder(test, customer.token, restaurant.id);
    const cancelledPending = await setStatus(test, customer.token, pending.id, 'CANCELLED', 'changed my mind');
    expect(cancelledPending.status).toBe(200);
    expect(cancelledPending.body.status).toBe('CANCELLED');

    const latePayment = await payOrder(test, pending);
    expect(latePayment.status).toBe(200);
    const stillCancelled = await api(test.app, 'GET', `/api/orders/${pending.id}`, { token: customer.token });
    expect(stillCancelled.body.status).toBe('CANCELLED');

    const placed = await paidOrder(test, customer.token, restaurant.id);
    const otherCannotCancel = await setStatus(test, otherCustomer.token, placed.id, 'CANCELLED');
    expect(otherCannotCancel.status).toBe(403);

    const readyOrder = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, readyOrder.id);
    const customerTooLate = await setStatus(test, customer.token, readyOrder.id, 'CANCELLED');
    expect(customerTooLate.status).toBe(409);
    expect(customerTooLate.body.error.code).toBe('ILLEGAL_TRANSITION');

    const offer = await waitForOffer(test, actors.riders, readyOrder.id);
    await acceptOffer(test, offer.rider, offer.offer_id);
    const loadBefore = (await api(test.app, 'GET', `/api/riders/${rider.id}/route`, { token: rider.token })).body.active_load;
    expect(loadBefore).toBe(1);

    const adminCancelled = await setStatus(test, adminToken, readyOrder.id, 'CANCELLED', 'ops cleanup');
    expect(adminCancelled.status).toBe(200);
    expect(adminCancelled.body.status).toBe('CANCELLED');

    const route = await api(test.app, 'GET', `/api/riders/${rider.id}/route`, { token: rider.token });
    expect(route.body.active_load).toBe(0);
    const activeOffers = test.services.db
      .prepare("SELECT COUNT(*) AS count FROM offers WHERE order_id = ? AND status = 'ACTIVE'")
      .get(readyOrder.id) as { count: number };
    expect(activeOffers.count).toBe(0);
  });
});

describe('payment signature details', () => {
  it('rejects stale signatures and records a successful webhook once', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const order = await createOrder(test, actors.customers[0].token, actors.restaurants[0].id);

    const stale = await sendWebhook(
      test,
      { id: 'evt_stale', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } },
      { timestamp: Math.floor(Date.now() / 1000) - 1000 },
    );
    expect(stale.status).toBe(401);

    const wrongAmount = await sendWebhook(test, {
      id: 'evt_wrong_amount',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total + 10 },
    });
    expect(wrongAmount.status).toBe(422);
    expect(wrongAmount.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    const event = { id: 'evt_once', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
    const responses = await Promise.all(Array.from({ length: 5 }, () => sendWebhook(test, event)));
    expect(responses.filter((response) => response.status === 200).length).toBe(5);
    expect(responses.filter((response) => response.body.outcome === 'placed' && response.body.duplicate !== true).length).toBe(1);
    expect(responses.filter((response) => response.body.duplicate === true).length).toBe(4);

    const payments = test.services.db.prepare('SELECT COUNT(*) AS count FROM payments WHERE order_id = ?').get(order.id) as {
      count: number;
    };
    expect(payments.count).toBe(1);

    const fresh = await api(test.app, 'GET', `/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect(fresh.body.status).toBe('PLACED');
  });
});
