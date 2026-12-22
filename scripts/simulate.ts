import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { buildSignatureHeader } from '../src/lib/webhook-signature.js';

/**
 * End-to-end load simulator (bonus G2).
 *
 * Usage:
 *   npm run simulate
 *   SIM_BASE_URL=https://your-app.fly.dev npm run simulate
 *
 * The target server must have ENABLE_EVAL_HOOKS=true. The script creates
 * 100 continuously moving riders and 200 customers, places and pays for 200
 * orders, then lets riders accept offers and complete deliveries while
 * reporting throughput and latency.
 */

const BASE_URL = (process.env.SIM_BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const ORDERS = Number(process.env.SIM_ORDERS ?? 200);
const RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 10);
const CONCURRENCY = Number(process.env.SIM_CONCURRENCY ?? 8);
const TIMEOUT_MS = Number(process.env.SIM_TIMEOUT_MS ?? 150_000);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RUN_ID = randomBytes(4).toString('hex');

const NEAR = { lat: 12.9716, lng: 77.5946 };
const DELIVERY = { lat: 12.9725, lng: 77.5955, address: '12 MG Road' };
const MENU = [
  { name: 'Paneer Bowl', price: 249, quantity: 1 },
  { name: 'Thali', price: 199, quantity: 2 },
  { name: 'Biryani', price: 299, quantity: 1 },
  { name: 'Masala Dosa', price: 149, quantity: 2 },
  { name: 'Idli Vada', price: 119, quantity: 1 },
];

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

interface OrderView {
  id: string;
  total: number;
  status: string;
}

interface RequestResult<T = any> {
  status: number;
  data: T;
}

const stats = {
  requests: 0,
  rateLimited: 0,
  unexpected: 0,
  locationPings: 0,
  offersAccepted: 0,
  batchedAccepts: 0,
  created: 0,
  ready: 0,
  delivered: 0,
  failed: 0,
  createLatenciesMs: [] as number[],
  deliveryLatenciesMs: [] as number[],
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request<T = any>(
  method: 'GET' | 'POST',
  path: string,
  options: { token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {},
): Promise<RequestResult<T>> {
  stats.requests += 1;
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined || options.rawBody !== undefined) headers['content-type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers,
      body: options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    stats.unexpected += 1;
    return { status: 0, data: { error: String(error) } };
  }

  if (response.status === 429) stats.rateLimited += 1;
  const text = await response.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

async function pay(order: OrderView): Promise<number> {
  const event = {
    id: `evt_sim_${RUN_ID}_${order.id}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  };
  const raw = JSON.stringify(event);
  const signature = buildSignatureHeader(WEBHOOK_SECRET, Math.floor(Date.now() / 1000), raw);
  const response = await request('POST', '/api/payments/webhook', {
    rawBody: raw,
    headers: { 'x-signature': signature },
  });
  return response.status;
}

async function main(): Promise<void> {
  console.log(`Tomato Live simulator → ${BASE_URL}`);
  console.log(`Run ${RUN_ID}: ${ORDERS} orders, ${RIDERS} riders, ${RESTAURANTS} restaurants`);

  const health = await request('GET', '/health');
  if (health.status !== 200) {
    throw new Error(`Server is not healthy at ${BASE_URL} (status ${health.status})`);
  }

  const actorsResponse = await request<{
    riders: Array<Actor & { capacity: number }>;
    restaurants: Actor[];
    customers: Actor[];
  }>('POST', '/api/eval/actors', {
    body: {
      riders: RIDERS,
      restaurants: RESTAURANTS,
      customers: ORDERS,
      near: NEAR,
      rider_capacity: 2,
    },
  });
  if (actorsResponse.status !== 201) {
    throw new Error(
      `POST /api/eval/actors failed with ${actorsResponse.status}: ${JSON.stringify(actorsResponse.data)}. ` +
        'Is ENABLE_EVAL_HOOKS=true on the server?',
    );
  }

  const { riders, restaurants, customers } = actorsResponse.data;
  console.log(`Actors ready: ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  const createdAt = new Map<string, number>();
  const acceptedOrders = new Set<string>();
  let running = true;

  // -------------------------------------------------------------------------
  // 100 riders moving around the city every 1.5 seconds.
  // -------------------------------------------------------------------------
  const positions = riders.map(() => ({
    lat: NEAR.lat + (Math.random() - 0.5) * 0.02,
    lng: NEAR.lng + (Math.random() - 0.5) * 0.02,
    heading: 0,
  }));

  let moving = true;
  const mover = (async () => {
    while (moving) {
      const started = Date.now();
      await Promise.all(
        riders.map(async (rider, index) => {
          const position = positions[index];
          position.heading = (position.heading + 20 + Math.random() * 40) % 360;
          position.lat = Math.max(NEAR.lat - 0.017, Math.min(NEAR.lat + 0.017, position.lat + (Math.random() - 0.5) * 0.003));
          position.lng = Math.max(NEAR.lng - 0.017, Math.min(NEAR.lng + 0.017, position.lng + (Math.random() - 0.5) * 0.003));

          const ping = await request('POST', `/api/riders/${rider.id}/location`, {
            token: rider.token,
            body: { lat: position.lat, lng: position.lng, heading: Math.round(position.heading), accuracy_m: 8 },
          });
          if (ping.status === 200) stats.locationPings += 1;
        }),
      );
      await sleep(Math.max(0, 1_500 - (Date.now() - started)));
    }
  })();

  // -------------------------------------------------------------------------
  // Riders poll their offers and complete accepted orders.
  // -------------------------------------------------------------------------
  const finishOrder = async (rider: Actor, orderId: string): Promise<void> => {
    try {
      await sleep(350 + Math.random() * 450);

      const pickupPoint = {
        lat: DELIVERY.lat + (Math.random() - 0.5) * 0.002,
        lng: DELIVERY.lng + (Math.random() - 0.5) * 0.002,
      };
      await request('POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { ...pickupPoint, heading: 0 },
      });

      const pickedUp = await request('POST', `/api/orders/${orderId}/status`, {
        token: rider.token,
        body: { status: 'PICKED_UP' },
      });
      if (pickedUp.status !== 200) {
        stats.failed += 1;
        return;
      }

      await sleep(500 + Math.random() * 700);
      await request('POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { ...DELIVERY, heading: 0 },
      });

      const delivered = await request('POST', `/api/orders/${orderId}/status`, {
        token: rider.token,
        body: { status: 'DELIVERED' },
      });
      if (delivered.status !== 200) {
        stats.failed += 1;
        return;
      }

      stats.delivered += 1;
      const startedAt = createdAt.get(orderId);
      if (startedAt) stats.deliveryLatenciesMs.push(Date.now() - startedAt);
    } catch {
      stats.failed += 1;
    }
  };

  const acceptLoop = (async () => {
    while (running) {
      const started = Date.now();
      await Promise.all(
        riders.map(async (rider) => {
          const offersResponse = await request<{ offers: Array<{ offer_id: string; order_id: string }> }>(
            'GET',
            `/api/riders/${rider.id}/offers`,
            { token: rider.token },
          );
          if (offersResponse.status !== 200 || !Array.isArray(offersResponse.data?.offers)) return;

          for (const offer of offersResponse.data.offers) {
            if (acceptedOrders.has(offer.order_id)) continue;
            const accepted = await request('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
              token: rider.token,
              body: {},
            });
            if (accepted.status !== 200) continue;

            acceptedOrders.add(offer.order_id);
            stats.offersAccepted += 1;
            if (accepted.data?.batched === true) stats.batchedAccepts += 1;
            void finishOrder(rider, offer.order_id);
          }
        }),
      );
      await sleep(Math.max(0, 400 - (Date.now() - started)));
    }
  })();

  // -------------------------------------------------------------------------
  // Create, pay for and ready all orders.
  // -------------------------------------------------------------------------
  const startedAt = Date.now();
  await mapLimit(
    Array.from({ length: ORDERS }, (_, index) => index),
    CONCURRENCY,
    async (index) => {
      const customer = customers[index % customers.length];
      const restaurant = restaurants[index % restaurants.length];
      const item = MENU[index % MENU.length];
      const delivery = {
        lat: DELIVERY.lat + (Math.random() - 0.5) * 0.004,
        lng: DELIVERY.lng + (Math.random() - 0.5) * 0.004,
        address: DELIVERY.address,
      };

      const created = await request<OrderView>('POST', '/api/orders', {
        token: customer.token,
        headers: { 'idempotency-key': `sim_${RUN_ID}_${index}` },
        body: {
          restaurant_id: restaurant.id,
          items: [{ name: item.name, price: item.price, quantity: item.quantity }],
          delivery,
        },
      });
      if (created.status !== 201) {
        stats.failed += 1;
        return;
      }
      createdAt.set(created.data.id, Date.now());
      stats.created += 1;

      const paidStatus = await pay(created.data);
      if (paidStatus !== 200) {
        stats.failed += 1;
        return;
      }

      const accepted = await request('POST', `/api/orders/${created.data.id}/status`, {
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      });
      if (accepted.status !== 200) {
        stats.failed += 1;
        return;
      }

      const ready = await request('POST', `/api/orders/${created.data.id}/status`, {
        token: restaurant.token,
        body: { status: 'READY' },
      });
      if (ready.status !== 200) {
        stats.failed += 1;
        return;
      }
      stats.ready += 1;
    },
  );

  const setupMs = Date.now() - startedAt;
  console.log(`Orders placed: ${stats.created}/${ORDERS} in ${(setupMs / 1000).toFixed(1)}s; waiting for deliveries...`);

  const deadline = Date.now() + TIMEOUT_MS;
  while (stats.delivered + stats.failed < ORDERS && Date.now() < deadline) {
    await sleep(500);
  }

  running = false;
  moving = false;
  await Promise.all([acceptLoop, mover]);

  const elapsedMs = Date.now() - startedAt;
  const finalHealth = await request('GET', '/health');

  console.log('');
  console.log('──────────────────────────── summary ────────────────────────────');
  console.log(`Elapsed                    ${(elapsedMs / 1000).toFixed(1)}s`);
  console.log(`Orders created             ${stats.created}/${ORDERS}`);
  console.log(`Orders ready               ${stats.ready}/${ORDERS}`);
  console.log(`Orders delivered           ${stats.delivered}/${ORDERS}`);
  console.log(`Failures                   ${stats.failed}`);
  console.log(`Offers accepted            ${stats.offersAccepted} (batched ${stats.batchedAccepts})`);
  console.log(`Location pings accepted    ${stats.locationPings}`);
  console.log(`HTTP requests              ${stats.requests} (429s: ${stats.rateLimited})`);
  console.log(
    `Delivery latency (create→delivered)  p50 ${(percentile(stats.deliveryLatenciesMs, 50) / 1000).toFixed(1)}s, ` +
      `p95 ${(percentile(stats.deliveryLatenciesMs, 95) / 1000).toFixed(1)}s, ` +
      `max ${(percentile(stats.deliveryLatenciesMs, 100) / 1000).toFixed(1)}s`,
  );
  console.log(`Final /health              ${JSON.stringify(finalHealth.data)}`);

  if (stats.delivered !== ORDERS) {
    console.error(`\nSimulation incomplete: ${stats.delivered}/${ORDERS} orders delivered.`);
    process.exitCode = 1;
  } else {
    console.log('\nAll orders delivered through the real dispatch pipeline.');
  }
}

main().catch((error) => {
  console.error('Simulation failed:', error);
  process.exitCode = 1;
});
