import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptOffer,
  api,
  createActors,
  createTestApp,
  loginAdmin,
  makeReady,
  paidOrder,
  pingRider,
  riderOffers,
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

describe('rider locations', () => {
  it('accepts a ping, normalises heading and persists it in a batch', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const [rider] = actors.riders;

    const ping = await pingRider(test, rider, 12.973, 77.596, { heading: 370, accuracy_m: 8 });
    expect(ping.status).toBe(200);
    expect(ping.body.accepted).toBe(true);
    expect(ping.body.heading).toBe(10);
    expect(ping.body.online).toBe(true);

    const stored = await waitFor(
      async () => {
        const row = test!.services.db
          .prepare('SELECT lat, lng, heading, accuracy_m, updated_at FROM rider_locations WHERE rider_id = ?')
          .get(rider.id) as { lat: number; lng: number; heading: number; accuracy_m: number; updated_at: number } | undefined;
        return row && row.lat === 12.973 ? row : null;
      },
      { label: 'buffered location flush' },
    );
    expect(stored.heading).toBe(10);
    expect(stored.lng).toBe(77.596);
    expect(stored.accuracy_m).toBe(8);

    const presence = await waitFor(
      async () => {
        const row = test!.services.db.prepare('SELECT online, last_seen_at FROM riders WHERE id = ?').get(rider.id) as {
          online: number;
          last_seen_at: number | null;
        };
        return row.online === 1 && row.last_seen_at !== null ? row : null;
      },
      { label: 'rider presence flush' },
    );
    expect(presence.online).toBe(1);
  });

  it('validates ping input and only lets a rider update their own position', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 2, restaurants: 1, customers: 1 });
    const [riderA, riderB] = actors.riders;

    const outOfRange = await pingRider(test, riderA, 91, 77);
    expect(outOfRange.status).toBe(422);
    expect(outOfRange.body.error.code).toBe('VALIDATION_ERROR');

    const badLng = await pingRider(test, riderA, 12.9, -181);
    expect(badLng.status).toBe(422);

    const wrongRider = await api(test.app, 'POST', `/api/riders/${riderA.id}/location`, {
      token: riderB.token,
      body: { lat: 12.9, lng: 77.5 },
    });
    expect(wrongRider.status).toBe(403);
    expect(wrongRider.body.error.code).toBe('FORBIDDEN');

    const customer = await api(test.app, 'POST', `/api/riders/${riderA.id}/location`, {
      token: actors.customers[0].token,
      body: { lat: 12.9, lng: 77.5 },
    });
    expect(customer.status).toBe(403);

    const missingAuth = await api(test.app, 'POST', `/api/riders/${riderA.id}/location`, {
      body: { lat: 12.9, lng: 77.5 },
    });
    expect(missingAuth.status).toBe(401);
  });

  it('hides a rider from dispatch once pings go stale and fails their acceptance', async () => {
    test = await createTestApp({ offlineAfterMs: 500, presenceSweepMs: 50, offerTimeoutMs: 5_000 });
    const actors = await createActors(test, { riders: 2, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [nearest, backup] = actors.riders;
    const point = restaurantPoint(test, restaurant.id);

    await pingRider(test, nearest, point.lat + 0.0003, point.lng);
    await pingRider(test, backup, point.lat + 0.003, point.lng);

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);

    const first = await waitForOffer(test, actors.riders, order.id);
    expect(first.rider.id).toBe(nearest.id);

    // Refresh the backup rider, then let the nearest rider's ping go stale.
    await sleep(200);
    await pingRider(test, backup, point.lat + 0.003, point.lng);
    await waitFor(async () => !test!.services.locations.isOnline(nearest.id), {
      timeoutMs: 2_000,
      label: 'nearest rider to go offline',
    });
    expect(test.services.locations.isOnline(backup.id)).toBe(true);

    const staleAccept = await acceptOffer(test, nearest, first.offer_id);
    expect(staleAccept.status).toBe(409);
    expect(staleAccept.body.error.code).toBe('RIDER_OFFLINE');

    const second = await waitForOffer(test, actors.riders, order.id, {
      excludeOfferIds: new Set([first.offer_id]),
      timeoutMs: 2_000,
    });
    expect(second.rider.id).toBe(backup.id);

    const accepted = await acceptOffer(test, backup, second.offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.rider_id).toBe(backup.id);
  });

  it('only exposes offers to the rider who owns them or an admin', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 2, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [riderA, riderB] = actors.riders;

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);
    const offer = await waitForOffer(test, actors.riders, order.id);

    const owner = await api(test.app, 'GET', `/api/riders/${offer.rider.id}/offers`, { token: offer.rider.token });
    expect(owner.status).toBe(200);
    expect(owner.body.offers).toEqual([{ offer_id: offer.offer_id, order_id: order.id }]);

    const other = offer.rider.id === riderA.id ? riderB : riderA;
    const forbidden = await api(test.app, 'GET', `/api/riders/${offer.rider.id}/offers`, { token: other.token });
    expect(forbidden.status).toBe(403);

    const adminToken = await loginAdmin(test);
    const asAdmin = await api(test.app, 'GET', `/api/riders/${offer.rider.id}/offers`, { token: adminToken });
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.offers).toHaveLength(1);
    expect(await riderOffers(test, offer.rider)).toHaveLength(1);
  });
});
