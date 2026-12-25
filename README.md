# Tomato Live — Order Dispatch & Live Tracking Backend

A production-shaped backend for Tomato's order lifecycle: idempotent order creation, signed payment
webhooks, queued rider dispatch with 30-second offers, live SSE tracking with ETA, a grounded support
agent, and delay diagnostics for ops. Built for the AccioJob Round 2 brief.

- **Stack:** Node 24, TypeScript, Fastify 5, SQLite (better-sqlite3, WAL), JWT (`jose`), Zod, bcrypt.
- **API docs:** Swagger UI at `/docs` (OpenAPI JSON at `/docs/json` and `/openapi.json`).
- **No external services needed:** one process, one SQLite file, zero npm runtime daemons.

| Area | What you get |
| --- | --- |
| Orders | `POST /api/orders` with `Idempotency-Key`, strict state machine, cancellation rules |
| Dispatch | Durable SQLite job queue, nearest-rider offers, 30s expiry → next rider, capacity checks |
| Concurrency | `BEGIN IMMEDIATE` transactions + partial unique indexes (one active offer/order, one active assignment/order) |
| Payments | HMAC-SHA256 webhook (`X-Signature: t=…,v1=…`), ±300s tolerance, replay protection, exact amount check |
| Locations | In-memory grid for nearest-rider queries, batched SQLite upserts every 250 ms, 60s offline detection |
| Tracking | SSE per order: snapshot, status, assignment, rider location + live ETA, heartbeats, clean terminal close |
| Support | Tool-calling support agent grounded in real order data; deterministic by default, optional LLM engine |
| Ops | Delay classification per stage (`/api/ops/delays`) and surge/demand report (`/api/ops/surge`) |
| Bonuses | Order batching (2 per rider), surge-aware pricing/dispatch, token-bucket rate limiting |
| Tests | 35 integration tests over the real HTTP layer + a 200-order / 100-rider load simulator |

---

## Quick start

Requirements: Node.js **22 or newer** (developed on Node 24) and npm.

```bash
npm install
cp .env.example .env        # optional for local dev; sensible defaults are built in
npm run dev                 # tsx watch, http://localhost:3000
```

Or run the compiled build:

```bash
npm run build
npm start
```

Useful URLs once running:

- `http://localhost:3000/docs` — Swagger UI (try requests with **Authorize**)
- `http://localhost:3000/health` — liveness, queue depth, tracked/online riders
- `http://localhost:3000/openapi.json` — raw OpenAPI 3.0 document

The database file (`./data/tomato.db` by default) and schema are created on first boot. An admin user
is seeded from `ADMIN_EMAIL` / `ADMIN_PASSWORD` (defaults: `admin@tomato.local` / `Admin@12345!`).

**Evaluator note:** `POST /api/eval/actors` is enabled by default (the brief's evaluator calls it)
and can be turned off with `ENABLE_EVAL_HOOKS=false`. It is also explicitly `true` in `.env.example`,
the `Dockerfile`, `fly.toml` and `render.yaml`.

### Tests

```bash
npm run check      # typecheck + 35 integration tests + build (one-command readiness check)
npm test           # 35 integration tests (vitest), each against a throwaway SQLite database
npm run typecheck  # strict TypeScript, no emit
```

A local `.env` (copied from `.env.example`, git-ignored) gives you working defaults out of the box.
Set `JWT_SECRET` and `ADMIN_PASSWORD` before exposing the service beyond your machine.

### Load simulation (bonus G2)

With a server running (locally or deployed), `ENABLE_EVAL_HOOKS=true`:

```bash
npm run simulate
# or against a deployment:
SIM_BASE_URL=https://<your-app>.fly.dev npm run simulate
```

It creates 100 continuously moving riders and 200 orders (one per customer), pays each through the
signed webhook, moves orders through accept → ready, lets riders accept offers and complete
pickup/delivery, and prints throughput and latency percentiles. Tunables: `SIM_RIDERS`,
`SIM_ORDERS`, `SIM_RESTAURANTS`, `SIM_CONCURRENCY`, `SIM_TIMEOUT_MS`, `WEBHOOK_SECRET`.

Example run from this repo (local, 200 orders / 100 riders):

```
Orders placed: 200/200 in 3.9s; waiting for deliveries...
Elapsed                    7.4s
Orders delivered           200/200
Offers accepted            200 (batched 11)
HTTP requests              3903 (429s: 0)
Delivery latency (create→delivered)  p50 2.3s, p95 2.8s, max 3.2s
```

---

## End-to-end walkthrough (curl)

This is the same flow the integration tests and evaluator use. Requires `ENABLE_EVAL_HOOKS=true`.

```bash
export BASE=http://localhost:3000

# 1. Create actors. Riders start online at `near`.
curl -s -X POST $BASE/api/eval/actors -H 'content-type: application/json' -d '{
  "riders": 2, "restaurants": 1, "customers": 1,
  "near": { "lat": 12.9716, "lng": 77.5946 }, "rider_capacity": 2
}' > actors.json

# (pull ids/tokens out with jq or node — jq shown for brevity)
CUSTOMER=$(jq -r '.customers[0].token' actors.json)
RESTAURANT=$(jq -r '.restaurants[0].token' actors.json)
RESTAURANT_ID=$(jq -r '.restaurants[0].id' actors.json)
RIDER_ID=$(jq -r '.riders[0].id' actors.json)
RIDER_TOKEN=$(jq -r '.riders[0].token' actors.json)

# 2. Create an order (idempotent). Replaying the same key + body returns the same order.
curl -s -X POST $BASE/api/orders \
  -H "authorization: Bearer $CUSTOMER" \
  -H 'idempotency-key: order-1' \
  -H 'content-type: application/json' \
  -d "{
    \"restaurant_id\": \"$RESTAURANT_ID\",
    \"items\": [{ \"name\": \"Paneer Bowl\", \"price\": 249, \"quantity\": 2 }],
    \"delivery\": { \"lat\": 12.9725, \"lng\": 77.5955, \"address\": \"12 MG Road\" }
  }" > order.json
ORDER_ID=$(jq -r '.id' order.json)
TOTAL=$(jq -r '.total' order.json)

# 3. Pay via the signed webhook (order becomes PLACED).
#    Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
#    Secret: whsec_aiopen_r2_test. The tests' `sendWebhook` helper shows the exact code.
#    (See "Payments webhook" below for a Node one-liner.)

# 4. Restaurant accepts, then marks READY -> this queues dispatch (no work in the HTTP request).
curl -s -X POST $BASE/api/orders/$ORDER_ID/status -H "authorization: Bearer $RESTAURANT" \
  -H 'content-type: application/json' -d '{ "status": "ACCEPTED" }'
curl -s -X POST $BASE/api/orders/$ORDER_ID/status -H "authorization: Bearer $RESTAURANT" \
  -H 'content-type: application/json' -d '{ "status": "READY" }'

# 5. Rider sees the offer and accepts it.
curl -s $BASE/api/riders/$RIDER_ID/offers -H "authorization: Bearer $RIDER_TOKEN"
# -> { "offers": [ { "offer_id": "off_…", "order_id": "ord_…" } ] }
curl -s -X POST $BASE/api/riders/$RIDER_ID/offers/<OFFER_ID>/accept \
  -H "authorization: Bearer $RIDER_TOKEN" -H 'content-type: application/json' -d '{}'

# 6. Track live (SSE). Browser EventSource can pass ?token=; curl can use the header.
curl -N "$BASE/api/orders/$ORDER_ID/track?token=$CUSTOMER"

# 7. Rider location pings (also flow to open SSE streams with a fresh ETA).
curl -s -X POST $BASE/api/riders/$RIDER_ID/location -H "authorization: Bearer $RIDER_TOKEN" \
  -H 'content-type: application/json' -d '{ "lat": 12.9722, "lng": 77.5952, "heading": 45 }'

# 8. Pickup and delivery.
curl -s -X POST $BASE/api/orders/$ORDER_ID/status -H "authorization: Bearer $RIDER_TOKEN" \
  -H 'content-type: application/json' -d '{ "status": "PICKED_UP" }'
curl -s -X POST $BASE/api/orders/$ORDER_ID/status -H "authorization: Bearer $RIDER_TOKEN" \
  -H 'content-type: application/json' -d '{ "status": "DELIVERED" }'
```

---

## API reference (summary)

Full schemas, examples and error codes live in Swagger at `/docs`. Every error uses one envelope:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Order cannot move from PLACED to DELIVERED", "details": { "from": "PLACED", "to": "DELIVERED" } }, "request_id": "req_…" }
```

`x-request-id` is returned on every response. Money is **rupees** in JSON (integers are stored as
paise internally). Timestamps are ISO-8601 strings.

### Auth & roles

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | public | `{email, password (≥8), name, role: customer\|restaurant\|rider, capacity?, restaurant?}` → `201 {token, token_type, expires_in, user}` |
| `POST` | `/api/auth/login` | public | `{email, password}` → `{token, token_type, expires_in, user}` |
| `GET` | `/api/auth/me` | any token | `{user}` (rider/restaurant profiles included) |

Bearer JWTs (`HS256`, 7-day default) carry `role` ∈ `customer | restaurant | rider | admin`. Roles are
enforced per route; object ownership is enforced in the service layer.

### Orders

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/orders` | customer | Requires `Idempotency-Key`. `201` + `Location` + `Idempotency-Replayed: true/false` |
| `GET` | `/api/orders` | any role | `?status=…&limit=1..100`; customers see own, restaurants see own, riders see assigned, admin sees all |
| `GET` | `/api/orders/:id` | owner / assigned rider / rider with active offer / admin | Full order view with rider, ETA, batch info |
| `POST` | `/api/orders/:id/status` | role + ownership dependent | `{status, reason?}` — see state machine |
| `GET` | `/api/orders/:id/timeline` | same as `GET /api/orders/:id` | Audit trail (`order_events`) |
| `GET` | `/api/orders/:id/track` | same as `GET /api/orders/:id` | SSE stream; `Authorization` header or `?token=` |

Order body (aliases in brackets are accepted and normalised before hashing):
`restaurant_id`, `items: [{ name, price | unit_price, quantity? (default 1) }]` or
`items: [{ menu_item_id, quantity? }]`, `delivery: { lat, lng, address? }`.

Order view highlights: `id`, `status`, `total`, `subtotal`, `delivery_fee`, `surge_multiplier`,
`payment_status`, `restaurant`, `items`, `delivery`, `rider` (`id, name, capacity, active_load, online,
last_seen_at, lat, lng, heading`), `eta_seconds`, `eta_at`, `batched`, `batch_size`, `cancellation`,
and lifecycle timestamps.

**State machine**

```
PAYMENT_PENDING ──payment.succeeded──▶ PLACED ──restaurant──▶ ACCEPTED ──restaurant──▶ READY
       │                                 │                       │                      │
       │ payment.failed                  │ cancel                │ cancel               │ assigned rider
       ▼                                 ▼                       ▼                      ▼
   CANCELLED ◀── customer / restaurant / admin (rules below) ── CANCELLED            PICKED_UP ──rider──▶ DELIVERED
```

- `PLACED` and `PAYMENT_PENDING` are controlled by the payment flow; posting them to `/status` is a `409 ILLEGAL_TRANSITION`.
- `ACCEPTED` (from `PLACED`) and `READY` (from `ACCEPTED`): owning restaurant or admin.
- `PICKED_UP` (from `READY`) and `DELIVERED` (from `PICKED_UP`): only the rider with the active assignment.
- `CANCELLED`: customer from `PAYMENT_PENDING`/`PLACED`/`ACCEPTED`; restaurant only from `PLACED`; admin from `PAYMENT_PENDING`/`PLACED`/`ACCEPTED`/`READY`. Cancelling closes any active offer and releases the rider's capacity immediately.
- Any other transition returns `409 ILLEGAL_TRANSITION` with `{from, to}` details. Repeating a terminal transition is also `409`.

Order creation is idempotent per `(user, Idempotency-Key)`. Replaying the same body returns the
original order (`201`, `Idempotency-Replayed: true`); the same key with a different body returns
`409 IDEMPOTENCY_KEY_REUSED`. The check-and-insert runs inside `BEGIN IMMEDIATE`, so simultaneous
requests with one key produce exactly one row (covered by tests).

### Riders, offers, locations

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/riders/:id/location` | that rider | `{lat, lng, heading?, accuracy_m?}` → `{accepted: true, …}` |
| `GET` | `/api/riders/:id/offers` | that rider or admin | `{offers: [{offer_id, order_id}]}` — active, unexpired offers, oldest first |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | that rider | `{accepted: true, offer_id, order_id, assignment_id, rider_id, accepted_at, batched}` |
| `GET` | `/api/riders/:id/route` | that rider or admin | capacity, active load, online flag, ordered stops and full order views |

Offer acceptance errors: `404 OFFER_NOT_FOUND` (missing or not this rider's), `409
OFFER_ALREADY_ACCEPTED`, `409 OFFER_EXPIRED`, `409 OFFER_CANCELLED`, `409 RIDER_OFFLINE`, `409
RIDER_AT_CAPACITY`, `409 ORDER_NOT_DISPATCHABLE`, `409 ORDER_ALREADY_ASSIGNED`.

Eval actors are created online at `near`; like every rider, they stay online while they keep sending
location pings and go offline after `OFFLINE_AFTER_MS` (60s by default) without one.

### Payments webhook

`POST /api/payments/webhook`

- Header: `X-Signature: t=<unix seconds>,v1=<hex>`
- Signature: `HMAC-SHA256(secret, "<t>.<exact raw request body>")`, where the secret is
  `WEBHOOK_SECRET` (default `whsec_aiopen_r2_test`). Multiple `v1` values are accepted for key rotation.
- Accepted timestamp skew: ±300s (`WEBHOOK_TOLERANCE_SECONDS`).
- Body: `{ "id": "evt_…", "type": "payment.succeeded" | "payment.failed" | "…", "data": { "order_id": "ord_…", "amount": 798 } }`

Outcomes (all `200` unless noted):

| Situation | Response |
| --- | --- |
| `payment.succeeded`, order `PAYMENT_PENDING`, amount matches | order → `PLACED`; `{outcome: "placed", status: "PLACED"}`; inserts payment + events; publishes SSE |
| Same event id + same raw body (retry/replay) | `{duplicate: true, outcome: "placed", …}` — no state change |
| Same event id + different payload | `409 WEBHOOK_EVENT_ID_REUSED` |
| A different event for an already-paid order | `{duplicate: true, outcome: "already_paid"}` |
| Amount ≠ order total | `422 PAYMENT_AMOUNT_MISMATCH` (not recorded; provider may retry) |
| Order already `CANCELLED` (or otherwise not pending) | `{ignored: true, outcome: "ignored_cancelled"}` — never revives the order |
| `payment.failed` on a pending order | order → `CANCELLED` (`payment_status: FAILED`, `cancellation_reason: PAYMENT_FAILED`); `{outcome: "payment_failed"}` |
| Unknown event type | `{ignored: true, outcome: "ignored_event_type"}` |
| Missing/invalid signature or timestamp out of range | `401 INVALID_SIGNATURE` |
| Malformed JSON | `400 INVALID_JSON` |

Signing a webhook body from Node (same code the tests and simulator use):

```js
import { createHmac } from 'node:crypto';
const secret = 'whsec_aiopen_r2_test';
const raw = JSON.stringify({ id: 'evt_123', type: 'payment.succeeded', data: { order_id: 'ord_…', amount: 798 } });
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
const signature = `t=${t},v1=${v1}`;
// POST raw to /api/payments/webhook with headers: content-type: application/json, x-signature: signature
```

### Tracking (SSE)

`GET /api/orders/:id/track` responds with `text/event-stream`. Authenticate with the normal bearer
header, or `?token=<jwt>` for browser `EventSource`. Every event is an unnamed `data:` line
containing JSON with a `type` field:

| `type` | When | Key fields |
| --- | --- | --- |
| `snapshot` | Immediately on connect | `order`, `status`, `eta_seconds`, `eta_at` |
| `order.status` | Any lifecycle change | `status`, `previous_status`, `order` |
| `order.assigned` | A rider accepts the offer | `rider_id`, `batched`, `order` |
| `rider.location` | Location ping for the assigned rider | `lat`, `lng`, `heading`, `location`, `eta_seconds`, `eta_at` |
| `rider.status` | Assigned rider goes offline | `rider_id`, `online: false`, `order` |
| `stream.close` | Order reached `DELIVERED` or `CANCELLED` | `status`; server then ends the response |

Comment heartbeats (`: heartbeat <ts>`) are sent every 15s. Connecting to an already-terminal order
returns the snapshot and closes immediately. `order` is always the same representation as
`GET /api/orders/:id`, computed at publish time.

**ETA model:** straight-line haversine distance ÷ `RIDER_SPEED_KMH` + handover buffer
(`ETA_BUFFER_SECONDS`), plus 2 minutes per earlier active stop on a batched route. While `READY` the
estimate covers rider→restaurant→drop-off; while `PICKED_UP` it covers rider→drop-off. `DELIVERED`
reports `0`; otherwise `null`.

### Support, ops, eval, health

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/support/ask` | any authenticated role | `{question (2–500 chars), order_id?}` → `{answer, intent, order_id, status, tools_used, data, engine}` |
| `GET` | `/api/ops/delays` | admin | `?limit=1..500&include_terminal=true` → delayed orders first, grouped `by_reason` |
| `GET` | `/api/ops/surge` | admin | Online/idle riders, per-zone demand/supply/multiplier |
| `POST` | `/api/eval/actors` | public when enabled | `{riders, restaurants, customers, near:{lat,lng}, rider_capacity}` → exact actor arrays |
| `GET` | `/health` | public | `{status, service, now, uptime_seconds, queue:{pending,processing,failed}, riders:{tracked,online,dirty}}` |

`POST /api/eval/actors` returns exactly:

```json
{
  "riders":      [{ "id": "rid_…", "token": "eyJ…", "capacity": 2 }],
  "restaurants": [{ "id": "rest_…", "token": "eyJ…" }],
  "customers":   [{ "id": "cust_…", "token": "eyJ…" }]
}
```

The actors are real users/rows with real JWTs; eval riders start online at `near` and empty offers.
When `ENABLE_EVAL_HOOKS` is off the route returns `404 EVAL_DISABLED`.

**Support agent.** Without `LLM_API_KEY`, a deterministic tool-calling planner resolves the caller's
most relevant order (or the explicit `order_id`), calls `get_order`, `diagnose_delay` (and
`get_order_timeline` for lateness questions) and builds the answer from their return values.
`intent` is one of `where_is_my_order`, `why_is_it_late`, `order_status`, `no_order`; `tools_used`
lists the tools actually called. If `LLM_API_KEY` is set, an OpenAI-compatible chat-completions model
runs a real tool loop over the same three functions (max 4 turns, 8s timeout) and its answer is only
used when it called at least one tool, names the true status string, and does not mention another
lifecycle status; otherwise the deterministic answer is returned and `engine` stays `"rules"`.
Every answer carries `data.order` and `data.diagnosis`, so any claim can be checked.

**Delay classification.** `diagnoseDelay` is a pure function of stored timestamps, live presence and
fixed thresholds (`DELAY_THRESHOLDS` in `src/services/delay.service.ts`):

| Stage / status | Threshold | Reason when overdue |
| --- | --- | --- |
| `PAYMENT_PENDING` | 120s | `PAYMENT_PENDING` |
| `PLACED` | 180s since payment | `RESTAURANT_NOT_ACCEPTED` |
| `ACCEPTED` | 600s since accept | `RESTAURANT_PREPARING` |
| `READY`, no assignment | 45s since ready | `AWAITING_RIDER_ACCEPTANCE` if an offer is out, else `NO_RIDER_AVAILABLE` |
| `READY`, assigned | 180s since ready | `AWAITING_PICKUP` (or `RIDER_OFFLINE` if the rider's presence is stale) |
| `PICKED_UP` | trip estimate + buffer + 300s grace | `RIDER_TRANSIT_DELAY` (or `RIDER_OFFLINE`) |
| `DELIVERED` | full end-to-end allowance | `DELIVERED_LATE`; otherwise `ON_TIME` |
| `CANCELLED` | — | `CANCELLED` |

Not-yet-overdue orders report `delayed: false`, `reason: "NOT_DELAYED"` (or `ON_TIME`) with the
threshold and seconds used in `evidence`/`waited_seconds`.

---

## Design notes

### Dispatch is a queued job worker, never an HTTP side effect

Marking an order `READY` writes a `jobs` row (`dispatch.order`) inside the same transaction as the
status change. A single in-process worker claims due jobs (`PROCESSING`), runs one at a time, and
wakes immediately when a job is enqueued. If no rider is in range the job is rescheduled after
`DISPATCH_RETRY_MS`; crashed `PROCESSING` jobs are reset on boot and failed jobs retry with capped
exponential backoff (5 attempts). Offers also schedule an `offer.expire` job for `expires_at`, so
"accept within 30 seconds" holds even if no one calls accept.

Dispatch picks the nearest online rider with spare capacity inside `DISPATCH_RADIUS_KM` (± surge
widening). Riders who already hold an active offer are skipped; riders who let an offer for the same
order expire are skipped for 5 minutes so the order moves down the list. If nobody idle is in range,
a loaded rider (below `MAX_BATCH_ORDERS` and capacity) is considered when the new pickup is within
`BATCH_PICKUP_RADIUS_KM` of the rider/existing stops and the drop is near the existing drop or in a
similar direction.

### Why double assignment is impossible

Three independent layers, all tested:

1. **Database invariants.** Partial unique indexes: `offers(order_id) WHERE status='ACTIVE'`,
   `offers(rider_id) WHERE status='ACTIVE'`, `assignments(order_id) WHERE status='ACTIVE'`. A second
   active offer for an order or a second active assignment for an order fails at the SQLite level
   even if every application `if` were removed.
2. **Serialised critical sections.** Offer creation, offer acceptance, expiry, cancellation and
   capacity changes run inside `BEGIN IMMEDIATE` transactions on a single connection, so they cannot
   interleave. Acceptance re-checks offer status, expiry (`now < expires_at`), order status
   (`READY`), existing active assignment, rider online state, and `active_load < capacity` inside
   that transaction. The capacity increment itself is conditional (`UPDATE … WHERE active_load <
   capacity`), and the order update is conditional (`WHERE status='READY' AND assigned_rider_id IS
   NULL`); if either does not change exactly one row, the transaction throws and everything rolls
   back.
3. **Single worker.** Only one dispatch worker exists, so two dispatch passes cannot both create
   offers for the same order.

**Late acceptance.** If an accept request reaches the server at `expires_at` or later, the offer is
expired (and the next dispatch queued) inside the accept transaction and the API returns `409
OFFER_EXPIRED`; the rider's load is never incremented. If the expiry job already ran, the offer's
status is `EXPIRED` and the same response is returned. The inverse race — worker waking at 29.99s
while the accept commits — is settled by the same transaction lock: whoever enters first wins, the
other sees the final state. A losing rider's duplicate accept returns `OFFER_ALREADY_ACCEPTED`, and
an accept for an order already assigned to someone else returns `ORDER_ALREADY_ASSIGNED`.

### Idempotency and payments

- Order creation: per-user `idempotency_keys` row stores a SHA-256 hash of the canonicalised body and
  the original JSON response. The replay check happens before pricing and again inside the write
  transaction; mismatched bodies get `409 IDEMPOTENCY_KEY_REUSED`. A replayed response is the stored
  original, so totals stay stable even if surge changes later.
- Payments: HMAC verification uses the exact raw bytes captured by a custom JSON parser before the
  signature is checked; timestamp tolerance is ±300s; comparison is constant-time
  (`crypto.timingSafeEqual`). Inside one transaction keyed by the provider event id we check
  `webhook_events` for replays (same payload hash → duplicate response, different hash → `409`),
  validate the amount, and only then move `PAYMENT_PENDING → PLACED`, inserting into `payments`
  (unique per order) and `webhook_events`. Late or duplicate success events for cancelled/paid
  orders are acknowledged but never change state, so the provider stops retrying without risk of
  reviving or double-placing an order. A `payment.succeeded` for a pending order that was already
  cancelled is ignored; a `payment.failed` cancels a pending order. Concurrent identical deliveries
  produce one state change and one payment row.

### Locations at scale

`POST /api/riders/:id/location` does not write SQLite on the request path. It updates a per-rider
object in an in-memory grid (`cell → rider ids`, 0.01° cells by default), marks the rider dirty, and
publishes an SSE location event only for orders that actually have subscribers. Every
`LOCATION_FLUSH_MS` (default 250ms) all dirty riders are written in **one** transaction with
`INSERT … ON CONFLICT DO UPDATE` into `rider_locations` (one row per rider, not an append-only
history) plus a presence update. A sweeper every `PRESENCE_SWEEP_MS` marks riders offline after
`OFFLINE_AFTER_MS` without a ping (default 60s), in memory and in SQLite, and notifies subscribers
of affected orders. Nearest-rider search computes the bounding box for the radius and visits only
the intersecting grid cells, so query cost scales with local density, not total fleet size. The
grid is rebuilt from `rider_locations` at boot. With a 5s ping from 100 riders this is ~4 small
batch writes per second instead of 20 single-row writes per second, and ping latency is a map
lookup.

### Bonuses

- **Batching.** When no idle rider is in range, an order can be offered as a batch (`batched: true`
  on the offer/accept response and order view) to a rider with `active_load < min(capacity,
  MAX_BATCH_ORDERS)` whose current stops are nearby and in a compatible direction. Batched routes
  add a 2-minute ETA penalty per earlier stop. Default max 2 orders per rider.
- **Surge-aware assignment.** `computeSurge` compares waiting unassigned `READY` orders and online
  riders with spare capacity in a ~2 km zone (`zoneKey`, 0.02° cells): `1 + 0.4 × demand/supply`,
  clamped to `MAX_SURGE` (2.5), or 2.5× when supply is zero. The multiplier at order creation sets
  `delivery_fee = base × multiplier` and is stored on the order; dispatch widens its search radius
  by 35% per unit of surge and scales rider payout. `GET /api/ops/surge` exposes the live zones.
- **Rate limiting.** In-memory token buckets per client/IP with standard `RateLimit-*` and
  `Retry-After` headers: 30k/min global per IP, per-route buckets (order create 2000/min, status
  writes 1200/min, location pings 240/min, accept 300/min, login 120/min, support 120/min, eval
  actors 120/min), and `429 RATE_LIMITED` on exhaustion. `RATE_LIMIT_DISABLED=true` turns it off
  (used by tests).

### Error handling and validation

All bodies, params and queries are validated with Zod (`422 VALIDATION_ERROR` with field-level
`details`). Unknown routes return `404 ROUTE_NOT_FOUND`; malformed JSON returns `400 INVALID_JSON`;
oversized bodies return `413 PAYLOAD_TOO_LARGE`; every response carries `x-request-id`, and
authorization headers/signatures and tokens are redacted from logs.

---

## Configuration

All variables are optional; see `.env.example`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | HTTP listener |
| `DATABASE_PATH` | `./data/tomato.db` | SQLite file (use a persistent-disk path in production) |
| `LOG_LEVEL` | `info` (`silent` in test) | Pino log level |
| `JWT_SECRET`, `JWT_TTL_SECONDS` | dev secret, `604800` | Token signing and lifetime |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` | `admin@tomato.local`, `Admin@12345!`, `Tomato Admin` | Seeded admin account |
| `ENABLE_EVAL_HOOKS` | `true` | Exposes `POST /api/eval/actors`; set `false` to disable |
| `WEBHOOK_SECRET`, `WEBHOOK_TOLERANCE_SECONDS` | `whsec_aiopen_r2_test`, `300` | Payment signature secret and timestamp window |
| `OFFER_TIMEOUT_MS` | `30000` | Offer validity window |
| `OFFLINE_AFTER_MS`, `PRESENCE_SWEEP_MS` | `60000`, `2000` | Offline detection |
| `DISPATCH_RADIUS_KM`, `DISPATCH_RETRY_MS` | `5`, `1500` | Search radius and retry cadence when nobody is in range |
| `MAX_BATCH_ORDERS`, `BATCH_PICKUP_RADIUS_KM`, `BATCH_DROPOFF_RADIUS_KM` | `2`, `2`, `3` | Batching limits |
| `RIDER_SPEED_KMH`, `ETA_BUFFER_SECONDS` | `20`, `60` | ETA model |
| `BASE_DELIVERY_FEE_PAISE`, `RIDER_BASE_PAY_PAISE`, `RIDER_PER_KM_PAISE`, `MAX_SURGE` | `2000`, `1500`, `800`, `2.5` | Pricing, payout, surge cap |
| `LOCATION_FLUSH_MS`, `LOCATION_CELL_DEG` | `250`, `0.01` | Location batch cadence and grid size |
| `RATE_LIMIT_DISABLED`, `RATE_LIMIT_GLOBAL_PER_MIN` | `false`, `30000` | Rate limiter |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | unset, `https://api.openai.com/v1`, `gpt-4o-mini` | Optional support LLM |
| `CORS_ORIGIN` | `*` | Comma-separated allowed origins |

---

## Deployment

The app is a single stateless-code process with one stateful file (SQLite) and in-memory presence,
so any container host with a persistent disk works. **Run one instance only**; see "Scaling out".

### Docker (any host)

```bash
docker build -t tomato-live .
docker run -d --name tomato-live -p 3000:3000 \
  -v tomato_data:/data \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e ADMIN_PASSWORD='choose-a-strong-password' \
  -e ENABLE_EVAL_HOOKS=true \
  tomato-live
```

The image runs as the non-root `node` user, mounts `/data` for `tomato.db`, and has a `HEALTHCHECK`
against `/health`.

### Fly.io (primary suggestion — cheap, simple volume)

`fly.toml` is included. It pins `min_machines_running = max_machines_running = 1`, forces HTTPS,
mounts a volume at `/data`, and health-checks `/health`.

```bash
# 1. edit `app` in fly.toml to a globally unique name
fly launch --no-deploy                 # picks up the existing fly.toml
fly volumes create tomato_data --region bom --size 1
fly secrets set JWT_SECRET="$(openssl rand -hex 32)" ADMIN_PASSWORD='choose-a-strong-password'
fly deploy
fly open                               # https://<app>.fly.dev/docs
```

### Render

`render.yaml` is a Blueprint with a web service, persistent disk at `/var/data`, and generated
`JWT_SECRET`. Render disks require a paid instance type (`starter` in the blueprint). Push the repo
to GitHub, then **New → Blueprint** in Render and pick the repo.

**After deploying**, verify:

```bash
curl -s https://<your-app>/health
curl -s -o /dev/null -w '%{http_code}\n' https://<your-app>/docs
SIM_BASE_URL=https://<your-app> npm run simulate
```

### Scaling out (and why one machine is enough for this brief)

The in-process dispatch worker, WebSocket-free SSE broker, location grid and token buckets assume a
single Node process. One 1-vCPU instance with SQLite/WAL handles the simulation burst easily
(200 orders and 100 riders in ~7s locally, ~3.9k requests). To run multiple instances you would:
move the job queue to Redis/Postgres with `SELECT … FOR UPDATE SKIP LOCKED` or a single leader
worker, move SSE fan-out to Redis pub/sub, move presence to Redis GEO, move rate-limit buckets to
Redis, and move SQLite to Postgres (the partial unique indexes map directly to Postgres partial
unique indexes). The service boundaries in `src/services` are already split along those lines.

---

## Project structure

```
src/
  app.ts                 Fastify app: raw JSON parser, CORS, Swagger, error envelope, routes, lifecycle
  server.ts              Entrypoint: load config, listen, graceful shutdown
  config.ts              Env parsing with defaults and validation
  context.ts             Service wiring, start/stop hooks
  openapi.json           OpenAPI 3.0 contract (served at /docs and /openapi.json)
  db/
    database.ts          SQLite open + pragmas, `immediate()` transaction helper
    schema.sql           Tables, constraints, indexes (incl. partial unique dispatch guards)
  lib/
    errors.ts            AppError + helpers, Zod error mapping
    geo.ts               Haversine, grid cells, surge zones, ETA, direction similarity
    ids.ts, money.ts, rate-limit.ts, auth-types.ts, webhook-signature.ts
  location/location-store.ts   In-memory grid, batched flush, offline sweep
  realtime/broker.ts           Per-order in-process pub/sub
  routes/                auth, orders (+SSE), riders, payments, support, ops, eval, health, guards, Zod schemas
  services/
    order.service.ts     Idempotent creation, state machine, cancellation
    dispatch.engine.ts   Job queue/worker, candidate selection, offers, expiry, acceptance, batching
    tracking.service.ts  Event publishing, snapshots, location/offline notifications
    payment.service.ts   Signature verification, replay protection, order placement
    support.service.ts   Grounded support agent (rules planner + optional LLM tool loop)
    delay.service.ts     Delay diagnosis + thresholds
    surge.service.ts, ops.service.ts, rider.service.ts, eval.service.ts, auth.service.ts,
    presenters.ts, order-input.ts, order-types.ts
tests/
  helpers.ts             Test app builder (temp DB, short timers), API/actor/order/webhook helpers
  auth-and-orders.test.ts  Validation, roles, idempotent create (incl. concurrent), state machine, payments
  dispatch.test.ts         Nearest rider, expiry → next rider, capacity, batching, surge, cancel, payment-after-cancel
  location.test.ts         Ping validation/auth, batched persistence, offline failure, offer visibility
  tracking.test.ts         SSE lifecycle events, ETA, terminal close, auth, timeline
  support.test.ts          Grounded answers, delay classification, ops reports
  api-and-eval.test.ts     Eval actors, auth details, payment failures/replays, docs/health, rate limiter
scripts/
  simulate.ts            200-order / 100-moving-rider end-to-end load simulator
  copy-assets.mjs        Copies schema.sql and openapi.json into dist after tsc
Dockerfile, .dockerignore, fly.toml, render.yaml, .env.example
```

## Assumptions

- Payments are mocked by the provider webhook described above; there is no real PSP integration.
- The delivery fee shown to the customer is fixed when the order is created (including any surge at
  that moment); dispatch surge later only affects radius and rider payout.
- A rider may hold up to `capacity` active orders, but batching is capped at `MAX_BATCH_ORDERS` (2).
- Restaurants are created via registration or the eval hook; there is no menu-management API. Inline
  item name + price is accepted, or `menu_item_id` if a menu row exists.
- An offer that expires is never re-sent to the same rider for 5 minutes, which keeps "moves to the
  next rider" predictable when the pool is small.
- SSE streams are per-process; clients should reconnect with `EventSource` (the server sends
  `retry: 3000` and a fresh `snapshot` on every connection).
