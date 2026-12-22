import { z } from 'zod';
import type { OrderStatus } from '../services/order-types.js';

export const ORDER_STATUSES: [OrderStatus, ...OrderStatus[]] = [
  'PAYMENT_PENDING',
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email('A valid email is required').max(254),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().trim().min(2).max(80),
  role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
  capacity: z.number().int().min(1).max(10).optional(),
  restaurant: z
    .object({
      name: z.string().trim().min(1).max(120).optional(),
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
    })
    .optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, 'Email is required').max(254),
  password: z.string().min(1, 'Password is required').max(128),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().trim().max(300).optional(),
  cancellation_reason: z.string().trim().max(300).optional(),
});

export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(-360).max(720).nullable().optional(),
  accuracy_m: z.number().finite().min(0).max(10_000).nullable().optional(),
});

export const supportAskSchema = z.object({
  question: z.string().trim().min(2, 'Ask a question').max(500),
  order_id: z.string().trim().min(1).max(100).optional(),
});

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(2_000).default(0),
  restaurants: z.number().int().min(0).max(2_000).default(0),
  customers: z.number().int().min(0).max(2_000).default(0),
  near: z
    .object({
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export const listOrdersQuerySchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const delayReportQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  include_terminal: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => value === true || value === 'true' || value === '1'),
});
