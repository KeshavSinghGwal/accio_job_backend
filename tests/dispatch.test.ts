import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptOffer,
  api,
  createActors,
  createOrder,
  createTestApp,
  loginAdmin,
  makeReady,
  paidOrder,
  payOrder,
  pingRider,
  riderOffers,
  setStatus,
  sleep,
  waitFor,
  waitForOffer,
  type TestApp,
} from './helpers.js';

let test: TestApp | null = null;

afterEach(async () => {
  await test?.close();
  test = null;
});

function restaurantPoint(app: TestApp, restaurantId: string): { lat: number; lng: number } {
  return app.services.db
    .prepare('SELECT lat, lng FROM restaurants WHERE id = ?')
    .get(restaurantId) as { lat: number; lng: number };
}

describe('dispatch offers', () => {
  it('offers to the nearest online rider and assigns exactly once', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 3, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [nearest, middle, far] = actors.riders;
    const point = restaurantPoint(test, restaurant.id);

    // Eval actors start at random spots; pin them to known distances so the
    // "nearest free rider" guarantee is actually exercised.
    await pingRider(test, nearest, point.lat + 0.0003, point.lng);
    await pingRider(test, middle, point.lat + 0.004, point.lng);
    await pingRider(test, far, point.lat + 0.008, point.lng);

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);

    const offer = await waitForOffer(test, actors.riders, order.id);
    expect(offer.rider.id).toBe(nearest.id);
    expect(await riderOffers(test, middle)).toHaveLength(0);
    expect(await riderOffers(test, far)).toHaveLength(0);

    const accepted = await acceptOffer(test, nearest, offer.offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.accepted).toBe(true);
    expect(accepted.body.order_id).toBe(order.id);
    expect(accepted.body.assignment_id).toMatch(/^asg_/);

    const view = await api(test.app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
    expect(view.body.status).toBe('READY');
    expect(view.body.rider_id).toBe(nearest.id);
    expect(view.body.rider.online).toBe(true);

    const duplicate = await acceptOffer(test, nearest, offer.offer_id);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('OFFER_ALREADY_ACCEPTED');

    // A different rider cannot see or accept someone else's offer.
    const stolen = await acceptOffer(test, middle, offer.offer_id);
    expect(stolen.status).toBe(404);
    expect(stolen.body.error.code).toBe('OFFER_NOT_FOUND');

    const route = await api(test.app, 'GET', `/api/riders/${nearest.id}/route`, { token: nearest.token });
    expect(route.body.active_load).toBe(1);
    expect(route.body.stops).toHaveLength(1);
    expect(route.body.stops[0].order_id).toBe(order.id);
  });

  it('expires an unanswered offer and moves the order to the next rider', async () => {
    test = await createTestApp({ offerTimeoutMs: 250 });
    const actors = await createActors(test, { riders: 2, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const point = restaurantPoint(test, restaurant.id);

    await pingRider(test, actors.riders[0], point.lat + 0.0003, point.lng);
    await pingRider(test, actors.riders[1], point.lat + 0.002, point.lng);

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);

    const first = await waitForOffer(test, actors.riders, order.id);
    await sleep(350);

    const late = await acceptOffer(test, first.rider, first.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');

    const second = await waitForOffer(test, actors.riders, order.id, {
      excludeOfferIds: new Set([first.offer_id]),
      timeoutMs: 3_000,
    });
    expect(second.rider.id).not.toBe(first.rider.id);
    expect(second.offer_id).not.toBe(first.offer_id);

    const accepted = await acceptOffer(test, second.rider, second.offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.rider_id).toBe(second.rider.id);

    const statuses = test.services.db
      .prepare('SELECT status FROM offers WHERE order_id = ? ORDER BY created_at ASC')
      .all(order.id) as Array<{ status: string }>;
    expect(statuses.map((row) => row.status)).toEqual(['EXPIRED', 'ACCEPTED']);
  });

  it('never assigns beyond capacity and frees a slot on delivery', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [rider] = actors.riders;

    const first = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, first.id);
    const firstOffer = await waitForOffer(test, actors.riders, first.id);
    await acceptOffer(test, rider, firstOffer.offer_id);

    const second = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, second.id);

    // The only rider is full, so no offer may go out for the second order.
    await sleep(400);
    expect(await riderOffers(test, rider)).toHaveLength(0);
    const unassigned = await api(test.app, 'GET', `/api/orders/${second.id}`, { token: customer.token });
    expect(unassigned.body.status).toBe('READY');
    expect(unassigned.body.rider_id).toBeNull();

    await setStatus(test, rider.token, first.id, 'PICKED_UP');
    await setStatus(test, rider.token, first.id, 'DELIVERED');

    const secondOffer = await waitForOffer(test, actors.riders, second.id, { timeoutMs: 3_000 });
    expect(secondOffer.order_id).toBe(second.id);
    const accepted = await acceptOffer(test, rider, secondOffer.offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.batched).toBe(false);
  });

  it('batches a second order onto a loaded rider when no idle rider is in range', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [rider] = actors.riders;

    const first = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, first.id);
    const firstOffer = await waitForOffer(test, actors.riders, first.id);
    const firstAccept = await acceptOffer(test, rider, firstOffer.offer_id);
    expect(firstAccept.body.batched).toBe(false);

    const second = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, second.id);

    const secondOffer = await waitForOffer(test, actors.riders, second.id, { timeoutMs: 4_000 });
    expect(secondOffer.rider.id).toBe(rider.id);

    const offerRow = test.services.db.prepare('SELECT batched FROM offers WHERE id = ?').get(secondOffer.offer_id) as {
      batched: number;
    };
    expect(offerRow.batched).toBe(1);

    const accepted = await acceptOffer(test, rider, secondOffer.offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.batched).toBe(true);

    const route = await api(test.app, 'GET', `/api/riders/${rider.id}/route`, { token: rider.token });
    expect(route.body.active_load).toBe(2);
    expect(route.body.stops).toHaveLength(2);
    expect(route.body.orders.every((order: { batched: boolean }) => order.batched === true)).toBe(true);

    await setStatus(test, rider.token, first.id, 'PICKED_UP');
    await setStatus(test, rider.token, first.id, 'DELIVERED');

    const after = await api(test.app, 'GET', `/api/riders/${rider.id}/route`, { token: rider.token });
    expect(after.body.active_load).toBe(1);
    expect(after.body.orders[0].batched).toBe(false);
  });

  it('applies surge to the delivery fee when ready orders outnumber riders', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 0, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;

    for (let index = 0; index < 3; index += 1) {
      const order = await paidOrder(test, customer.token, restaurant.id);
      await makeReady(test, restaurant.token, order.id);
    }

    const surcharged = await createOrder(test, customer.token, restaurant.id);
    expect(surcharged.status).toBe('PAYMENT_PENDING');
    expect(surcharged.surge_multiplier).toBe(2.5);
    expect(surcharged.delivery_fee).toBe(50);

    const adminToken = await loginAdmin(test);
    const report = await api(test.app, 'GET', '/api/ops/surge', { token: adminToken });
    expect(report.status).toBe(200);
    expect(report.body.max_multiplier).toBe(2.5);
    expect(report.body.zones[0].demand).toBeGreaterThanOrEqual(3);
    expect(report.body.zones[0].supply).toBe(0);
  });

  it('cancels an outstanding offer without assigning the order', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [rider] = actors.riders;
    const adminToken = await loginAdmin(test);

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);
    const offer = await waitForOffer(test, actors.riders, order.id);

    const cancelled = await setStatus(test, adminToken, order.id, 'CANCELLED', 'restaurant closed');
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');

    const late = await acceptOffer(test, rider, offer.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_CANCELLED');

    const active = test.services.db
      .prepare("SELECT COUNT(*) AS count FROM assignments WHERE order_id = ? AND status = 'ACTIVE'")
      .get(order.id) as { count: number };
    expect(active.count).toBe(0);

    const orderRow = test.services.db.prepare('SELECT assigned_rider_id FROM orders WHERE id = ?').get(order.id) as {
      assigned_rider_id: string | null;
    };
    expect(orderRow.assigned_rider_id).toBeNull();
  });

  it('rejects a payment that arrives for an already cancelled order without reviving it', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const order = await createOrder(test, actors.customers[0].token, actors.restaurants[0].id);

    const cancelled = await setStatus(test, actors.customers[0].token, order.id, 'CANCELLED', 'changed my mind');
    expect(cancelled.status).toBe(200);

    const paid = await payOrder(test, order);
    expect(paid.status).toBe(200);
    expect(paid.body.ignored).toBe(true);
    expect(paid.body.status).toBe('CANCELLED');

    const view = await api(test.app, 'GET', `/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect(view.body.status).toBe('CANCELLED');
    expect(view.body.payment_status).toBe('PENDING');
  });

  it('keeps a rider online across pings and shows the accepted order in their list', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [rider] = actors.riders;

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);
    const offer = await waitForOffer(test, actors.riders, order.id);
    await acceptOffer(test, rider, offer.offer_id);

    const list = await api(test.app, 'GET', '/api/orders?status=READY', { token: rider.token });
    expect(list.status).toBe(200);
    expect(list.body.orders.map((item: { id: string }) => item.id)).toContain(order.id);

    await waitFor(
      async () => {
        const row = test!.services.db
          .prepare('SELECT online FROM riders WHERE id = ?')
          .get(rider.id) as { online: number };
        return row.online === 1;
      },
      { label: 'rider presence persisted' },
    );
  });
});
