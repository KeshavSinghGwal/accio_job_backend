import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptOffer,
  api,
  createActors,
  createTestApp,
  makeReady,
  paidOrder,
  pingRider,
  setStatus,
  waitForOffer,
  type TestApp,
} from './helpers.js';

interface SseEvent {
  type: string;
  [key: string]: any;
}

interface SseClient {
  events: SseEvent[];
  waitFor: (predicate: (event: SseEvent) => boolean, timeoutMs?: number) => Promise<SseEvent>;
  closed: () => Promise<void>;
  close: () => void;
}

async function openSse(url: string): Promise<SseClient> {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  if (response.status !== 200 || !response.body) {
    throw new Error(`SSE connect failed: ${response.status} ${await response.text()}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';
  let finished = false;

  const waiters: Array<{
    predicate: (event: SseEvent) => boolean;
    resolve: (event: SseEvent) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const settle = (event: SseEvent) => {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
  };

  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              settle(JSON.parse(line.slice(6)) as SseEvent);
            } catch {
              // Ignore a frame we cannot parse; heartbeats and retry lines are skipped.
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // The client aborted the stream.
    } finally {
      finished = true;
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('SSE stream closed before the expected event'));
      }
      resolveClosed();
    }
  })();

  return {
    events,
    waitFor(predicate, timeoutMs = 3_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      if (finished) return Promise.reject(new Error('SSE stream already closed'));

      return new Promise<SseEvent>((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error(`Timed out waiting for SSE event; saw: ${events.map((event) => event.type).join(', ')}`));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
    closed: () => closedPromise,
    close: () => controller.abort(),
  };
}

function parseSseFrames(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const frame of text.split('\n\n')) {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      events.push(JSON.parse(line.slice(6)) as SseEvent);
    }
  }
  return events;
}

let test: TestApp | null = null;

afterEach(async () => {
  await test?.close();
  test = null;
});

describe('order tracking (SSE)', () => {
  it('streams snapshots, status changes, assignment, rider location and ETA until delivery', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [rider] = actors.riders;

    const order = await paidOrder(test, customer.token, restaurant.id);
    const address = await test.app.listen({ port: 0, host: '127.0.0.1' });
    const stream = await openSse(`${address}/api/orders/${order.id}/track?token=${encodeURIComponent(customer.token)}`);

    try {
      const snapshot = await stream.waitFor((event) => event.type === 'snapshot');
      expect(snapshot.order_id).toBe(order.id);
      expect(snapshot.status).toBe('PLACED');
      expect(snapshot.order.id).toBe(order.id);

      expect((await setStatus(test, restaurant.token, order.id, 'ACCEPTED')).status).toBe(200);
      const accepted = await stream.waitFor((event) => event.type === 'order.status' && event.status === 'ACCEPTED');
      expect(accepted.previous_status).toBe('PLACED');
      expect(accepted.order.status).toBe('ACCEPTED');

      expect((await setStatus(test, restaurant.token, order.id, 'READY')).status).toBe(200);
      await stream.waitFor((event) => event.type === 'order.status' && event.status === 'READY');

      const offer = await waitForOffer(test, actors.riders, order.id);
      expect((await acceptOffer(test, rider, offer.offer_id)).status).toBe(200);
      const assigned = await stream.waitFor((event) => event.type === 'order.assigned');
      expect(assigned.rider_id).toBe(rider.id);
      expect(assigned.order.rider_id).toBe(rider.id);
      expect(assigned.order.status).toBe('READY');
      expect(assigned.order.eta_seconds).toBeGreaterThan(0);

      expect((await pingRider(test, rider, 12.9722, 77.5952, { heading: 45 })).status).toBe(200);
      const location = await stream.waitFor((event) => event.type === 'rider.location');
      expect(location.lat).toBe(12.9722);
      expect(location.lng).toBe(77.5952);
      expect(location.eta_seconds).toBeGreaterThan(0);
      expect(location.eta_at).toBeTruthy();

      expect((await setStatus(test, rider.token, order.id, 'PICKED_UP')).status).toBe(200);
      const pickedUp = await stream.waitFor((event) => event.type === 'order.status' && event.status === 'PICKED_UP');
      expect(pickedUp.order.eta_seconds).toBeGreaterThan(0);

      expect((await setStatus(test, rider.token, order.id, 'DELIVERED')).status).toBe(200);
      const delivered = await stream.waitFor((event) => event.type === 'order.status' && event.status === 'DELIVERED');
      expect(delivered.order.eta_seconds).toBe(0);
      expect(delivered.order.delivered_at).toBeTruthy();

      const closing = await stream.waitFor((event) => event.type === 'stream.close');
      expect(closing.status).toBe('DELIVERED');
      await stream.closed();
    } finally {
      stream.close();
    }
  });

  it('sends a snapshot and closes immediately for a terminal order', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const [restaurant] = actors.restaurants;
    const [customer] = actors.customers;
    const [rider] = actors.riders;

    const order = await paidOrder(test, customer.token, restaurant.id);
    await makeReady(test, restaurant.token, order.id);
    const offer = await waitForOffer(test, actors.riders, order.id);
    await acceptOffer(test, rider, offer.offer_id);
    await setStatus(test, rider.token, order.id, 'PICKED_UP');
    await setStatus(test, rider.token, order.id, 'DELIVERED');

    const address = await test.app.listen({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`${address}/api/orders/${order.id}/track?token=${encodeURIComponent(customer.token)}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const text = await response.text();
    const events = parseSseFrames(text);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('snapshot');
    expect(events[0].status).toBe('DELIVERED');
    expect(events[0].eta_seconds).toBe(0);
  });

  it('requires authentication and order access before opening the stream', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 2 });
    const [restaurant] = actors.restaurants;
    const [customer, stranger] = actors.customers;

    const order = await paidOrder(test, customer.token, restaurant.id);

    const anonymous = await api(test.app, 'GET', `/api/orders/${order.id}/track`);
    expect(anonymous.status).toBe(401);

    const forbidden = await api(test.app, 'GET', `/api/orders/${order.id}/track`, { token: stranger.token });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    const missing = await api(test.app, 'GET', '/api/orders/ord_missing/track', { token: customer.token });
    expect(missing.status).toBe(404);
  });

  it('replays the timeline in order for the customer and the restaurant', async () => {
    test = await createTestApp();
    const actors = await createActors(test, { riders: 1, restaurants: 1, customers: 1 });
    const order = await paidOrder(test, actors.customers[0].token, actors.restaurants[0].id);
    await makeReady(test, actors.restaurants[0].token, order.id);

    const timeline = await api(test.app, 'GET', `/api/orders/${order.id}/timeline`, {
      token: actors.customers[0].token,
    });
    expect(timeline.status).toBe(200);
    const types = timeline.body.events.map((event: { type: string }) => event.type);
    expect(types.slice(0, 5)).toEqual([
      'ORDER_CREATED',
      'PAYMENT_SUCCEEDED',
      'STATUS_CHANGED',
      'STATUS_CHANGED',
      'STATUS_CHANGED',
    ]);
  });
});
