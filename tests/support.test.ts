import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptOffer,
  api,
  createActors,
  createTestApp,
  loginAdmin,
  makeReady,
  paidOrder,
  setStatus,
  waitForOffer,
  type TestApp,
} from './helpers.js';

let test: TestApp | null = null;

afterEach(async () => {
  await test?.close();
  test = null;
});

describe('support agent', () => {
  it('answers from the real order and diagnosis, never from the question alone', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 2 });
    const [restaurant] = actors.restaurants;
    const [customer, stranger] = actors.customers;
    const [rider] = actors.riders;

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);
    const offer = await waitForOffer(test, actors.riders, order.id);
    await acceptOffer(test, rider, offer.offer_id);
    await setStatus(test, rider.token, order.id, 'PICKED_UP');

    const answer = await api(test.app, 'POST', '/api/support/ask', {
      token: customer.token,
      body: { question: 'Where is my order? Is the rider close?' },
    });

    expect(answer.status).toBe(200);
    expect(answer.body.engine).toBe('rules');
    expect(answer.body.intent).toBe('where_is_my_order');
    expect(answer.body.order_id).toBe(order.id);
    expect(answer.body.status).toBe('PICKED_UP');
    expect(answer.body.tools_used).toEqual(expect.arrayContaining(['get_order', 'diagnose_delay']));
    expect(answer.body.data.order.id).toBe(order.id);
    expect(answer.body.data.order.status).toBe('PICKED_UP');
    expect(answer.body.data.diagnosis.order_status).toBe('PICKED_UP');
    expect(answer.body.answer).toContain('PICKED_UP');
    expect(answer.body.data.order.rider.id).toBe(rider.id);
    expect(answer.body.answer).toContain('Eval Rider');
    expect(answer.body.answer).toContain('km');

    const explicit = await api(test.app, 'POST', '/api/support/ask', {
      token: customer.token,
      body: { question: 'status?', order_id: order.id },
    });
    expect(explicit.status).toBe(200);
    expect(explicit.body.order_id).toBe(order.id);

    const forbidden = await api(test.app, 'POST', '/api/support/ask', {
      token: stranger.token,
      body: { question: 'Where is my order?', order_id: order.id },
    });
    expect(forbidden.status).toBe(403);

    const noOrders = await api(test.app, 'POST', '/api/support/ask', {
      token: stranger.token,
      body: { question: 'Where is my order?' },
    });
    expect(noOrders.status).toBe(200);
    expect(noOrders.body.intent).toBe('no_order');
    expect(noOrders.body.order_id).toBeNull();
    expect(noOrders.body.tools_used).toEqual([]);

    const tooShort = await api(test.app, 'POST', '/api/support/ask', {
      token: customer.token,
      body: { question: '?' },
    });
    expect(tooShort.status).toBe(422);
  });

  it('classifies an unassigned READY order as NO_RIDER_AVAILABLE with the real wait time', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 0, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);

    const sixtySecondsAgo = Date.now() - 60_000;
    test.services.db
      .prepare('UPDATE orders SET ready_at = ?, updated_at = ? WHERE id = ?')
      .run(sixtySecondsAgo, sixtySecondsAgo, order.id);

    const answer = await api(test.app, 'POST', '/api/support/ask', {
      token: customer.token,
      body: { question: 'Why is my order delayed?', order_id: order.id },
    });

    expect(answer.status).toBe(200);
    expect(answer.body.intent).toBe('why_is_it_late');
    expect(answer.body.status).toBe('READY');
    expect(answer.body.tools_used).toEqual(
      expect.arrayContaining(['get_order', 'diagnose_delay', 'get_order_timeline']),
    );

    const diagnosis = answer.body.data.diagnosis;
    expect(diagnosis.delayed).toBe(true);
    expect(diagnosis.reason).toBe('NO_RIDER_AVAILABLE');
    expect(diagnosis.stage).toBe('dispatch');
    expect(diagnosis.delay_seconds).toBeGreaterThanOrEqual(10);
    expect(diagnosis.threshold_seconds).toBe(45);
    expect(diagnosis.evidence.offers_tried).toBe(0);
    expect(Array.isArray(answer.body.data.timeline)).toBe(true);
    expect(answer.body.answer).toMatch(/no rider assigned/i);
    expect(answer.body.answer.toLowerCase()).toContain('delayed');
  });

  it('reports a delivered order as ON_TIME and a fresh unpaid order as not overdue', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [rider] = actors.riders;

    const pending = await api(test.app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': 'pending-key' },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Idli', price: 90, quantity: 1 }],
        delivery: { lat: 12.9725, lng: 77.5955 },
      },
    });
    const pendingAnswer = await api(test.app, 'POST', '/api/support/ask', {
      token: customer.token,
      body: { question: 'Where is my order?', order_id: pending.body.id },
    });
    expect(pendingAnswer.body.status).toBe('PAYMENT_PENDING');
    expect(pendingAnswer.body.data.diagnosis.delayed).toBe(false);
    expect(pendingAnswer.body.data.diagnosis.reason).toBe('NOT_DELAYED');
    expect(pendingAnswer.body.answer).toContain('PAYMENT_PENDING');

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);
    const offer = await waitForOffer(test, actors.riders, order.id);
    await acceptOffer(test, rider, offer.offer_id);
    await setStatus(test, rider.token, order.id, 'PICKED_UP');
    await setStatus(test, rider.token, order.id, 'DELIVERED');

    const delivered = await api(test.app, 'POST', '/api/support/ask', {
      token: customer.token,
      body: { question: 'Where is my order?', order_id: order.id },
    });
    expect(delivered.body.status).toBe('DELIVERED');
    expect(delivered.body.data.diagnosis.delayed).toBe(false);
    expect(delivered.body.data.diagnosis.reason).toBe('ON_TIME');
    expect(delivered.body.answer).toContain('DELIVERED');
  });
});

describe('ops endpoints', () => {
  it('restricts delay and surge reports to admins and lists delayed orders first', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 0, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);
    const sixtySecondsAgo = Date.now() - 60_000;
    test.services.db
      .prepare('UPDATE orders SET ready_at = ?, updated_at = ? WHERE id = ?')
      .run(sixtySecondsAgo, sixtySecondsAgo, order.id);

    const anonymous = await api(test.app, 'GET', '/api/ops/delays');
    expect(anonymous.status).toBe(401);

    const asCustomer = await api(test.app, 'GET', '/api/ops/delays', { token: customer.token });
    expect(asCustomer.status).toBe(403);

    const adminToken = await loginAdmin(test);
    const report = await api(test.app, 'GET', '/api/ops/delays', { token: adminToken });
    expect(report.status).toBe(200);
    expect(report.body.total).toBe(1);
    expect(report.body.delayed_count).toBe(1);
    expect(report.body.summary.by_reason.NO_RIDER_AVAILABLE).toBe(1);
    expect(report.body.orders[0].order_id).toBe(order.id);

    const surge = await api(test.app, 'GET', '/api/ops/surge', { token: adminToken });
    expect(surge.status).toBe(200);
    expect(surge.body.online_riders).toBe(0);
    expect(surge.body.zones[0].demand).toBe(1);
    expect(surge.body.zones[0].supply).toBe(0);
    expect(surge.body.max_multiplier).toBe(2.5);
  });
});
