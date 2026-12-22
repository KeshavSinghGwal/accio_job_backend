import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

export function signWebhook(secret: string, timestampSeconds: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
}

export function buildSignatureHeader(secret: string, timestampSeconds: number, rawBody: string): string {
  return `t=${timestampSeconds},v1=${signWebhook(secret, timestampSeconds, rawBody)}`;
}

export function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header) return null;

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === 'v1') {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export interface VerifyOptions {
  toleranceSeconds: number;
  nowSeconds?: number;
}

export type VerifyFailure = 'malformed' | 'timestamp_out_of_range' | 'signature_mismatch';

export function verifyWebhookSignature(
  secret: string,
  header: string | undefined,
  rawBody: string,
  options: VerifyOptions,
): { ok: true } | { ok: false; reason: VerifyFailure } {
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, reason: 'malformed' };

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > options.toleranceSeconds) {
    return { ok: false, reason: 'timestamp_out_of_range' };
  }

  const expected = Buffer.from(signWebhook(secret, parsed.timestamp, rawBody), 'hex');
  for (const candidateHex of parsed.signatures) {
    if (!/^[0-9a-f]{64}$/.test(candidateHex)) continue;
    const candidate = Buffer.from(candidateHex, 'hex');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return { ok: true };
    }
  }

  return { ok: false, reason: 'signature_mismatch' };
}
