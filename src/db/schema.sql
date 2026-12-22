-- Tomato Live schema. All timestamps are epoch milliseconds (UTC).
-- Money columns are integer paise.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity     INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  active_load  INTEGER NOT NULL DEFAULT 0,
  online       INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  created_at   INTEGER NOT NULL,
  CHECK (active_load >= 0 AND active_load <= capacity)
);

CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id   TEXT PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  lat        REAL NOT NULL,
  lng        REAL NOT NULL,
  heading    REAL,
  accuracy_m REAL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  lat        REAL NOT NULL,
  lng        REAL NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id                 TEXT PRIMARY KEY,
  customer_id        TEXT NOT NULL REFERENCES users(id),
  restaurant_id      TEXT NOT NULL REFERENCES restaurants(id),
  status             TEXT NOT NULL CHECK (status IN (
                       'PAYMENT_PENDING', 'PLACED', 'ACCEPTED', 'READY',
                       'PICKED_UP', 'DELIVERED', 'CANCELLED'
                     )),
  subtotal_paise     INTEGER NOT NULL CHECK (subtotal_paise >= 0),
  delivery_fee_paise INTEGER NOT NULL CHECK (delivery_fee_paise >= 0),
  total_paise        INTEGER NOT NULL CHECK (total_paise >= 0),
  surge_multiplier   REAL NOT NULL DEFAULT 1 CHECK (surge_multiplier >= 1),
  currency           TEXT NOT NULL DEFAULT 'INR',
  items_json         TEXT NOT NULL,
  delivery_lat       REAL NOT NULL,
  delivery_lng       REAL NOT NULL,
  delivery_address   TEXT,
  payment_status     TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  assigned_rider_id  TEXT REFERENCES riders(id),
  cancellation_reason TEXT,
  cancelled_by       TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  accepted_at        INTEGER,
  ready_at           INTEGER,
  picked_up_at       INTEGER,
  delivered_at       INTEGER,
  cancelled_at       INTEGER,
  CHECK (total_paise = subtotal_paise + delivery_fee_paise)
);

CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(assigned_rider_id);

CREATE TABLE IF NOT EXISTS order_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  data_json  TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id               TEXT PRIMARY KEY,
  order_id         TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id         TEXT NOT NULL REFERENCES riders(id),
  status           TEXT NOT NULL CHECK (status IN ('ACTIVE', 'ACCEPTED', 'EXPIRED', 'CANCELLED')),
  attempt          INTEGER NOT NULL,
  distance_km      REAL NOT NULL,
  pickup_distance_km REAL NOT NULL,
  payout_paise     INTEGER NOT NULL,
  surge_multiplier REAL NOT NULL DEFAULT 1,
  batched          INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  responded_at     INTEGER
);

-- These two partial indexes are the database-level guard rails for dispatch:
-- one live offer per order and one live offer per rider.
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_active_order ON offers(order_id) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_active_rider ON offers(rider_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_offers_rider ON offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order ON offers(order_id, created_at);

CREATE TABLE IF NOT EXISTS assignments (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id    TEXT NOT NULL REFERENCES riders(id),
  offer_id    TEXT NOT NULL REFERENCES offers(id),
  status      TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  assigned_at INTEGER NOT NULL,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER
);

-- An order can only ever have one ACTIVE assignment. Accepting a later offer
-- for the same order hits this index even if application checks were bypassed.
CREATE UNIQUE INDEX IF NOT EXISTS idx_assignments_active_order ON assignments(order_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_assignments_rider ON assignments(rider_id, status);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id       TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id     TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  order_id     TEXT,
  payload_hash TEXT NOT NULL,
  outcome      TEXT NOT NULL,
  received_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  event_id   TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL UNIQUE REFERENCES orders(id),
  amount_paise INTEGER NOT NULL,
  currency   TEXT NOT NULL DEFAULT 'INR',
  status     TEXT NOT NULL DEFAULT 'SUCCEEDED',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  type         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  run_at       INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'FAILED')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  locked_at    INTEGER,
  last_error   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(status, run_at, id);
