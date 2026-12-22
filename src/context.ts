import type { Config } from './config.js';
import type { Db } from './db/database.js';
import { TokenBucketLimiter } from './lib/rate-limit.js';
import { LocationStore } from './location/location-store.js';
import { RealtimeBroker } from './realtime/broker.js';
import { AuthService } from './services/auth.service.js';
import { DispatchEngine, type EngineLogger } from './services/dispatch.engine.js';
import { EvalService } from './services/eval.service.js';
import { OpsService } from './services/ops.service.js';
import { OrderService } from './services/order.service.js';
import { PaymentService } from './services/payment.service.js';
import { RiderService } from './services/rider.service.js';
import { SupportService } from './services/support.service.js';
import { TrackingService } from './services/tracking.service.js';

export interface AppServices {
  config: Config;
  db: Db;
  limiter: TokenBucketLimiter;
  auth: AuthService;
  broker: RealtimeBroker;
  locations: LocationStore;
  tracking: TrackingService;
  dispatch: DispatchEngine;
  orders: OrderService;
  riders: RiderService;
  payments: PaymentService;
  support: SupportService;
  ops: OpsService;
  eval: EvalService;
}

export async function createServices(config: Config, db: Db, logger: EngineLogger): Promise<AppServices> {
  const limiter = new TokenBucketLimiter(config.rateLimitDisabled);
  const auth = new AuthService(db, config);
  await auth.seedAdmin();

  const broker = new RealtimeBroker();
  const locations = new LocationStore(db, {
    flushMs: config.locationFlushMs,
    sweepMs: config.presenceSweepMs,
    offlineAfterMs: config.offlineAfterMs,
    cellSizeDeg: config.cellSizeDeg,
  });

  const tracking = new TrackingService(db, config, locations, broker);
  locations.onRidersOffline = (riderIds) => tracking.publishRidersOffline(riderIds);

  const dispatch = new DispatchEngine(db, config, locations, tracking, logger);
  const orders = new OrderService(db, config, locations, tracking, dispatch);
  const riders = new RiderService(db, config, locations, tracking, dispatch);
  const payments = new PaymentService(db, config, tracking);
  const support = new SupportService(db, config, locations, orders);
  const ops = new OpsService(db, config, locations);
  const evaluation = new EvalService(db, config, auth, locations);

  return {
    config,
    db,
    limiter,
    auth,
    broker,
    locations,
    tracking,
    dispatch,
    orders,
    riders,
    payments,
    support,
    ops,
    eval: evaluation,
  };
}

export function startServices(services: AppServices): void {
  services.locations.start();
  services.dispatch.start();
}

export async function stopServices(services: AppServices): Promise<void> {
  await services.dispatch.stop();
  services.locations.stop();
  services.broker.closeAll();
}
