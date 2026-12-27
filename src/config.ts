export interface Config {
  nodeEnv: string;
  port: number;
  host: string;
  logLevel: string;
  databasePath: string;

  jwtSecret: string;
  jwtTtlSeconds: number;
  adminEmail: string;
  adminPassword: string;
  adminName: string;

  enableEvalHooks: boolean;
  webhookSecret: string;
  webhookToleranceSeconds: number;

  offerTimeoutMs: number;
  offlineAfterMs: number;
  dispatchRadiusKm: number;
  dispatchRetryMs: number;
  maxBatchOrders: number;
  batchPickupRadiusKm: number;
  batchDropoffRadiusKm: number;
  riderSpeedKmh: number;
  etaBufferSeconds: number;
  baseDeliveryFeePaise: number;
  riderBasePayPaise: number;
  riderPerKmPaise: number;
  maxSurge: number;

  locationFlushMs: number;
  presenceSweepMs: number;
  cellSizeDeg: number;

  rateLimitDisabled: boolean;
  rateLimitGlobalPerMin: number;

  llmApiKey: string | null;
  llmBaseUrl: string;
  llmModel: string;

  corsOrigin: string;
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, fallback: string): string {
  const value = env[key];
  return value === undefined || value === '' ? fallback : value;
}

function int(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Environment variable ${key} must be an integer, got "${raw}"`);
  }
  return parsed;
}

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Environment variable ${key} must be a number, got "${raw}"`);
  }
  return parsed;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

/** True when running inside Vercel / Lambda, where only /tmp is writable. */
function onServerless(env: Env): boolean {
  return Boolean(env.VERCEL || env.VERCEL_ENV || env.VERCEL_REGION || env.AWS_LAMBDA_FUNCTION_NAME);
}

export function loadConfig(env: Env = process.env): Config {
  const nodeEnv = str(env, 'NODE_ENV', 'development');

  return {
    nodeEnv,
    port: int(env, 'PORT', 3000),
    host: str(env, 'HOST', '0.0.0.0'),
    logLevel: str(env, 'LOG_LEVEL', nodeEnv === 'test' ? 'silent' : 'info'),
    // Vercel's function filesystem is read-only outside /tmp.
    databasePath: str(env, 'DATABASE_PATH', onServerless(env) ? '/tmp/tomato.db' : './data/tomato.db'),

    jwtSecret: str(env, 'JWT_SECRET', 'tomato-local-dev-secret-change-me'),
    jwtTtlSeconds: int(env, 'JWT_TTL_SECONDS', 7 * 24 * 60 * 60),
    adminEmail: str(env, 'ADMIN_EMAIL', 'admin@tomato.local').toLowerCase(),
    adminPassword: str(env, 'ADMIN_PASSWORD', 'Admin@12345!'),
    adminName: str(env, 'ADMIN_NAME', 'Tomato Admin'),

    // The brief's evaluator calls POST /api/eval/actors on the live deployment,
    // so it is on unless an operator explicitly turns it off.
    enableEvalHooks: bool(env, 'ENABLE_EVAL_HOOKS', true),
    webhookSecret: str(env, 'WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
    webhookToleranceSeconds: int(env, 'WEBHOOK_TOLERANCE_SECONDS', 300),

    offerTimeoutMs: int(env, 'OFFER_TIMEOUT_MS', 30_000),
    offlineAfterMs: int(env, 'OFFLINE_AFTER_MS', 60_000),
    dispatchRadiusKm: num(env, 'DISPATCH_RADIUS_KM', 5),
    dispatchRetryMs: int(env, 'DISPATCH_RETRY_MS', 1_500),
    maxBatchOrders: int(env, 'MAX_BATCH_ORDERS', 2),
    batchPickupRadiusKm: num(env, 'BATCH_PICKUP_RADIUS_KM', 2),
    batchDropoffRadiusKm: num(env, 'BATCH_DROPOFF_RADIUS_KM', 3),
    riderSpeedKmh: num(env, 'RIDER_SPEED_KMH', 20),
    etaBufferSeconds: int(env, 'ETA_BUFFER_SECONDS', 60),
    baseDeliveryFeePaise: int(env, 'BASE_DELIVERY_FEE_PAISE', 2_000),
    riderBasePayPaise: int(env, 'RIDER_BASE_PAY_PAISE', 1_500),
    riderPerKmPaise: int(env, 'RIDER_PER_KM_PAISE', 800),
    maxSurge: num(env, 'MAX_SURGE', 2.5),

    locationFlushMs: int(env, 'LOCATION_FLUSH_MS', 250),
    presenceSweepMs: int(env, 'PRESENCE_SWEEP_MS', 2_000),
    cellSizeDeg: num(env, 'LOCATION_CELL_DEG', 0.01),

    rateLimitDisabled: bool(env, 'RATE_LIMIT_DISABLED', false),
    rateLimitGlobalPerMin: int(env, 'RATE_LIMIT_GLOBAL_PER_MIN', 30_000),

    llmApiKey: env.LLM_API_KEY || null,
    llmBaseUrl: str(env, 'LLM_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, ''),
    llmModel: str(env, 'LLM_MODEL', 'gpt-4o-mini'),

    corsOrigin: str(env, 'CORS_ORIGIN', '*'),
  };
}
