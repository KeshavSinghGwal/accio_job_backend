import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { iso } from '../lib/ids.js';
import { zoneKey } from '../lib/geo.js';
import type { LocationStore } from '../location/location-store.js';
import { diagnoseDelay, type DelayDiagnosis } from './delay.service.js';
import type { OrderRow } from './order-types.js';
import { computeSurge } from './surge.service.js';

export interface DelayReport {
  generated_at: string;
  total: number;
  delayed_count: number;
  summary: { by_reason: Record<string, number> };
  orders: DelayDiagnosis[];
}

export interface SurgeReport {
  generated_at: string;
  online_riders: number;
  idle_riders: number;
  max_multiplier: number;
  zones: Array<{ zone: string; center: { lat: number; lng: number }; demand: number; supply: number; multiplier: number }>;
}

export class OpsService {
  private readonly db: Db;
  private readonly config: Config;
  private readonly locations: LocationStore;

  constructor(db: Db, config: Config, locations: LocationStore) {
    this.db = db;
    this.config = config;
    this.locations = locations;
  }

  delayReport(options: { limit: number; includeTerminal: boolean }): DelayReport {
    const now = Date.now();
    const where = options.includeTerminal ? '' : "WHERE status NOT IN ('DELIVERED', 'CANCELLED')";
    const rows = this.db
      .prepare(`SELECT * FROM orders ${where} ORDER BY created_at ASC LIMIT ?`)
      .all(options.limit) as OrderRow[];

    const diagnoses = rows.map((order) => diagnoseDelay(this.db, this.config, this.locations, order, now));

    const byReason: Record<string, number> = {};
    for (const diagnosis of diagnoses) {
      byReason[diagnosis.reason] = (byReason[diagnosis.reason] ?? 0) + 1;
    }

    diagnoses.sort((a, b) => {
      if (a.delayed !== b.delayed) return a.delayed ? -1 : 1;
      return b.delay_seconds - a.delay_seconds;
    });

    return {
      generated_at: iso(now)!,
      total: diagnoses.length,
      delayed_count: diagnoses.filter((item) => item.delayed).length,
      summary: { by_reason: byReason },
      orders: diagnoses,
    };
  }

  surgeReport(): SurgeReport {
    const now = Date.now();

    const waiting = this.db
      .prepare("SELECT * FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL")
      .all() as OrderRow[];

    const zoneSeeds = new Map<string, { lat: number; lng: number }>();
    for (const order of waiting) {
      const key = zoneKey(order.delivery_lat, order.delivery_lng);
      if (!zoneSeeds.has(key)) zoneSeeds.set(key, { lat: order.delivery_lat, lng: order.delivery_lng });
    }

    const zones = [...zoneSeeds.entries()]
      .map(([zone, center]) => {
        const surge = computeSurge(this.db, this.locations, this.config, center.lat, center.lng, now);
        return {
          zone,
          center: { lat: Math.round(center.lat * 1000) / 1000, lng: Math.round(center.lng * 1000) / 1000 },
          demand: surge.demand,
          supply: surge.supply,
          multiplier: surge.multiplier,
        };
      })
      .sort((a, b) => b.multiplier - a.multiplier);

    const idle = this.db.prepare('SELECT id FROM riders WHERE active_load = 0').all() as Array<{ id: string }>;
    let idleOnline = 0;
    for (const rider of idle) {
      if (this.locations.isOnline(rider.id, now)) idleOnline++;
    }

    return {
      generated_at: iso(now)!,
      online_riders: this.locations.stats().online,
      idle_riders: idleOnline,
      max_multiplier: zones.reduce((max, zone) => Math.max(max, zone.multiplier), 1),
      zones,
    };
  }
}
