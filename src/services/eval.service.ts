import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { immediate } from '../db/database.js';
import { notFound } from '../lib/errors.js';
import { pointAtRadius, type LatLng } from '../lib/geo.js';
import { newId } from '../lib/ids.js';
import type { LocationStore } from '../location/location-store.js';
import type { AuthService, UserRow } from './auth.service.js';

export interface EvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: LatLng;
  rider_capacity: number;
}

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

const EVAL_PASSWORD = 'EvalPass123!';

/**
 * Evaluation-only actor factory. It creates real user rows and signs real JWTs,
 * so the rest of the system treats eval actors exactly like registered users.
 * Eval riders start online at `near` because dispatch only talks to riders who
 * have a fresh location.
 */
export class EvalService {
  private readonly db: Db;
  private readonly config: Config;
  private readonly auth: AuthService;
  private readonly locations: LocationStore;

  constructor(db: Db, config: Config, auth: AuthService, locations: LocationStore) {
    this.db = db;
    this.config = config;
    this.auth = auth;
    this.locations = locations;
  }

  async createActors(input: EvalActorsInput): Promise<EvalActorsResponse> {
    if (!this.config.enableEvalHooks) {
      throw notFound('EVAL_DISABLED', 'Eval hooks are disabled on this deployment');
    }

    const now = Date.now();
    const tag = newId('eval').slice(5, 13);
    const passwordHash = await this.auth.hashPassword(EVAL_PASSWORD);
    const near = input.near;

    const riderDrafts = Array.from({ length: input.riders }, (_, index) => {
      const id = newId('rid');
      const latLng = pointAtRadius(near, 0.05 + Math.random() * 1.1, Math.random() * Math.PI * 2);
      return {
        id,
        email: `eval.${tag}.r${index}@eval.tomato.local`,
        name: `Eval Rider ${index + 1}`,
        latLng,
      };
    });

    const restaurantDrafts = Array.from({ length: input.restaurants }, (_, index) => {
      const id = newId('rest');
      const latLng = pointAtRadius(near, 0.05 + Math.random() * 0.9, Math.random() * Math.PI * 2);
      return {
        id,
        email: `eval.${tag}.rest${index}@eval.tomato.local`,
        name: `Eval Kitchen ${index + 1}`,
        latLng,
      };
    });

    const customerDrafts = Array.from({ length: input.customers }, (_, index) => ({
      id: newId('cust'),
      email: `eval.${tag}.c${index}@eval.tomato.local`,
      name: `Eval Customer ${index + 1}`,
    }));

    const toUser = (draft: { id: string; email: string; name: string }, role: UserRow['role']): UserRow => ({
      id: draft.id,
      email: draft.email,
      password_hash: passwordHash,
      name: draft.name,
      role,
      created_at: now,
    });

    const [riderTokens, restaurantTokens, customerTokens] = await Promise.all([
      Promise.all(riderDrafts.map((draft) => this.auth.signToken(toUser(draft, 'rider')))),
      Promise.all(restaurantDrafts.map((draft) => this.auth.signToken(toUser(draft, 'restaurant')))),
      Promise.all(customerDrafts.map((draft) => this.auth.signToken(toUser(draft, 'customer')))),
    ]);

    const insertUser = this.db.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertRider = this.db.prepare(
      `INSERT INTO riders (id, capacity, active_load, online, last_seen_at, created_at)
       VALUES (?, ?, 0, 1, ?, ?)`,
    );
    const insertRiderLocation = this.db.prepare(
      'INSERT INTO rider_locations (rider_id, lat, lng, heading, accuracy_m, updated_at) VALUES (?, ?, ?, NULL, NULL, ?)',
    );
    const insertRestaurant = this.db.prepare(
      'INSERT INTO restaurants (id, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    immediate(this.db, () => {
      for (const draft of riderDrafts) {
        insertUser.run(draft.id, draft.email, passwordHash, draft.name, 'rider', now);
        insertRider.run(draft.id, input.rider_capacity, now, now);
        insertRiderLocation.run(draft.id, draft.latLng.lat, draft.latLng.lng, now);
      }
      for (const draft of restaurantDrafts) {
        insertUser.run(draft.id, draft.email, passwordHash, draft.name, 'restaurant', now);
        insertRestaurant.run(draft.id, draft.name, draft.latLng.lat, draft.latLng.lng, now);
      }
      for (const draft of customerDrafts) {
        insertUser.run(draft.id, draft.email, passwordHash, draft.name, 'customer', now);
      }
    });

    // Put the riders in the live grid immediately, then batch-write the rows.
    for (const draft of riderDrafts) {
      this.locations.upsert({
        riderId: draft.id,
        lat: draft.latLng.lat,
        lng: draft.latLng.lng,
        at: now,
      });
    }
    this.locations.flush();

    return {
      riders: riderDrafts.map((draft, index) => ({
        id: draft.id,
        token: riderTokens[index],
        capacity: input.rider_capacity,
      })),
      restaurants: restaurantDrafts.map((draft, index) => ({
        id: draft.id,
        token: restaurantTokens[index],
      })),
      customers: customerDrafts.map((draft, index) => ({
        id: draft.id,
        token: customerTokens[index],
      })),
    };
  }
}
