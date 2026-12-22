import { compare, hash } from 'bcryptjs';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import { immediate } from '../db/database.js';
import type { AuthUser, Role } from '../lib/auth-types.js';
import { AppError, conflict, unauthorized } from '../lib/errors.js';
import { newId, nowMs } from '../lib/ids.js';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: Role;
  created_at: number;
}

export interface RiderProfile {
  capacity: number;
  active_load: number;
  online: boolean;
}

export interface RestaurantProfile {
  name: string;
  lat: number;
  lng: number;
}

export interface PublicUser extends AuthUser {
  rider?: RiderProfile;
  restaurant?: RestaurantProfile;
}

export interface RegisterInput {
  email: string;
  password: string;
  name: string;
  role: Exclude<Role, 'admin'>;
  capacity?: number;
  restaurant?: { name: string; lat: number; lng: number };
}

const ROLE_PREFIX: Record<Role, string> = {
  customer: 'cust',
  restaurant: 'rest',
  rider: 'rid',
  admin: 'usr',
};

const BCRYPT_ROUNDS = 10;

export class AuthService {
  private readonly db: Db;
  private readonly config: Config;
  private readonly secretKey: Uint8Array;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
    this.secretKey = new TextEncoder().encode(config.jwtSecret);
  }

  async hashPassword(password: string): Promise<string> {
    return hash(password, BCRYPT_ROUNDS);
  }

  async signToken(user: Pick<UserRow, 'id' | 'role' | 'email' | 'name'>): Promise<string> {
    return new SignJWT({ role: user.role, email: user.email, name: user.name })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(user.id)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + this.config.jwtTtlSeconds)
      .sign(this.secretKey);
  }

  async verifyToken(token: string): Promise<AuthUser> {
    try {
      const { payload } = await jwtVerify(token, this.secretKey, { algorithms: ['HS256'] });
      const user = this.claimsToUser(payload);
      if (!user) throw new Error('Incomplete token payload');
      return user;
    } catch {
      throw unauthorized('The access token is missing, malformed or expired', 'INVALID_TOKEN');
    }
  }

  private claimsToUser(payload: JWTPayload): AuthUser | null {
    const { sub, role, email, name } = payload;
    if (
      typeof sub !== 'string' ||
      typeof email !== 'string' ||
      typeof name !== 'string' ||
      (role !== 'customer' && role !== 'restaurant' && role !== 'rider' && role !== 'admin')
    ) {
      return null;
    }
    return { id: sub, role, email, name };
  }

  async register(input: RegisterInput): Promise<{ token: string; user: PublicUser }> {
    const email = input.email.trim().toLowerCase();
    const existing = this.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    }

    const now = nowMs();
    const id = newId(ROLE_PREFIX[input.role]);
    const passwordHash = await this.hashPassword(input.password);

    try {
      immediate(this.db, () => {
        this.db
          .prepare('INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, email, passwordHash, input.name.trim(), input.role, now);

        if (input.role === 'rider') {
          this.db
            .prepare('INSERT INTO riders (id, capacity, active_load, online, last_seen_at, created_at) VALUES (?, ?, 0, 0, NULL, ?)')
            .run(id, input.capacity ?? 2, now);
        } else if (input.role === 'restaurant') {
          const restaurant = input.restaurant ?? { name: input.name.trim(), lat: 12.9716, lng: 77.5946 };
          this.db
            .prepare('INSERT INTO restaurants (id, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(id, restaurant.name, restaurant.lat, restaurant.lng, now);
        }
      });
    } catch (error) {
      // Two concurrent registrations can both pass the SELECT above.
      if (error instanceof Error && error.message.includes('UNIQUE')) {
        throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      }
      throw error;
    }

    const user: PublicUser = {
      id,
      role: input.role,
      email,
      name: input.name.trim(),
      ...(input.role === 'rider' ? { rider: { capacity: input.capacity ?? 2, active_load: 0, online: false } } : {}),
      ...(input.role === 'restaurant'
        ? {
            restaurant: input.restaurant ?? { name: input.name.trim(), lat: 12.9716, lng: 77.5946 },
          }
        : {}),
    };

    const token = await this.signToken(user);
    return { token, user };
  }

  async login(emailInput: string, password: string): Promise<{ token: string; user: PublicUser }> {
    const email = emailInput.trim().toLowerCase();
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined;
    const valid = row ? await compare(password, row.password_hash) : false;
    if (!row || !valid) {
      throw unauthorized('Email or password is incorrect', 'INVALID_CREDENTIALS');
    }

    const user = this.publicUser(row);
    const token = await this.signToken(row);
    return { token, user };
  }

  getUser(id: string): PublicUser | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    return row ? this.publicUser(row) : null;
  }

  private publicUser(row: UserRow): PublicUser {
    const user: PublicUser = { id: row.id, role: row.role, email: row.email, name: row.name };

    if (row.role === 'rider') {
      const rider = this.db
        .prepare('SELECT capacity, active_load, online FROM riders WHERE id = ?')
        .get(row.id) as { capacity: number; active_load: number; online: number } | undefined;
      if (rider) user.rider = { capacity: rider.capacity, active_load: rider.active_load, online: rider.online === 1 };
    } else if (row.role === 'restaurant') {
      const restaurant = this.db
        .prepare('SELECT name, lat, lng FROM restaurants WHERE id = ?')
        .get(row.id) as RestaurantProfile | undefined;
      if (restaurant) user.restaurant = restaurant;
    }

    return user;
  }

  async seedAdmin(): Promise<void> {
    const existing = this.db.prepare('SELECT id FROM users WHERE email = ?').get(this.config.adminEmail);
    if (existing) return;

    const passwordHash = await this.hashPassword(this.config.adminPassword);
    try {
      this.db
        .prepare('INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(newId('usr'), this.config.adminEmail, passwordHash, this.config.adminName, 'admin', nowMs());
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('UNIQUE'))) throw error;
    }
  }
}

export function assertRole(user: AuthUser, ...roles: Role[]): void {
  if (!roles.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', `This endpoint is only available to: ${roles.join(', ')}`);
  }
}
