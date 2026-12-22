import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseInput, validationError } from '../lib/errors.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const numberish = z.preprocess((value) => {
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return value;
}, z.number().finite());

const canonicalOrderSchema = z.object({
  restaurant_id: z.string().trim().min(1).max(100),
  items: z
    .array(
      z.object({
        menu_item_id: z.string().trim().min(1).max(100).nullable(),
        name: z.string().trim().min(1).max(120).nullable(),
        unit_price: numberish.pipe(z.number().positive().max(100_000)).nullable(),
        quantity: numberish.pipe(z.number().int().min(1).max(50)),
      }),
    )
    .min(1)
    .max(50),
  delivery: z.object({
    lat: numberish.pipe(z.number().min(-90).max(90)),
    lng: numberish.pipe(z.number().min(-180).max(180)),
    address: z.string().trim().max(300).nullable(),
  }),
});

export type CanonicalOrderInput = z.infer<typeof canonicalOrderSchema>;

/**
 * Accept the documented snake_case body plus a few common aliases. Tests and
 * demos tend to send delivery as either a nested object or flat fields; both
 * normalise to the same canonical shape before validation and hashing.
 */
export function parseCreateOrderBody(raw: unknown): CanonicalOrderInput {
  if (!isRecord(raw)) throw validationError('Request body must be a JSON object');

  const deliveryRaw = isRecord(raw.delivery)
    ? raw.delivery
    : isRecord(raw.dropoff)
      ? raw.dropoff
      : isRecord(raw.delivery_location)
        ? raw.delivery_location
        : {};

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems.map((entry) => {
    if (!isRecord(entry)) return entry;
    const menuItemId = entry.menu_item_id ?? entry.item_id ?? null;
    const name = entry.name ?? entry.title ?? null;
    const price = entry.unit_price ?? entry.price ?? null;
    const quantity = entry.quantity ?? entry.qty ?? 1;
    return {
      menu_item_id: typeof menuItemId === 'string' && menuItemId.trim() !== '' ? menuItemId : null,
      name: typeof name === 'string' && name.trim() !== '' ? name : null,
      unit_price: price,
      quantity,
    };
  });

  const candidate = {
    restaurant_id: raw.restaurant_id ?? raw.restaurantId,
    items,
    delivery: {
      lat: deliveryRaw.lat ?? raw.delivery_lat ?? raw.dropoff_lat ?? raw.lat,
      lng: deliveryRaw.lng ?? raw.delivery_lng ?? raw.dropoff_lng ?? raw.lng,
      address: deliveryRaw.address ?? raw.delivery_address ?? raw.address ?? null,
    },
  };

  return parseInput(canonicalOrderSchema, candidate, 'Order payload is invalid');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function hashOrderInput(input: CanonicalOrderInput): string {
  return createHash('sha256').update(stableStringify(input)).digest('hex');
}
