/**
 * Credentials for paired Aura devices.
 *
 *   access token   short-lived (15 min), HMAC-signed, checked on every request
 *                  without a database lookup for the signature itself:
 *                  "at1.<base64url payload>.<base64url signature>"
 *   refresh token  long-lived random secret; only its SHA-256 is stored in
 *                  `devices`. Rotates on every use (see api/v1/auth.ts).
 *   pairing code   8 characters shown in the web app (and inside the QR setup
 *                  string), valid for 10 minutes, usable once.
 *
 * Aura already handles this exact model for Audiobookshelf (access + rotating
 * refresh token, refresh on 401), so its token plumbing carries over.
 */
import { base64UrlToString, bytesToBase64Url, stringToBase64Url, timingSafeEqual } from "../lib/bytes";

/** Access-token lifetime. Short, so a revoked device loses access quickly. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
/** Pairing-code lifetime. */
export const PAIRING_CODE_TTL_MS = 10 * 60_000;
/** How long the previous refresh token keeps working after a rotation. */
export const REFRESH_GRACE_MS = 2 * 60_000;

/** What an access token proves. */
export interface AccessClaims {
  userId: string;
  deviceId: string;
}

/** Imported HMAC keys per isolate, keyed by the secret itself. */
const keyCache = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    keyCache.set(secret, key);
  }
  return key;
}

async function sign(secret: string, data: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(data));
  return bytesToBase64Url(new Uint8Array(sig));
}

/**
 * Create a signed access token.
 * @param secret TOKEN_SIGNING_KEY
 * @param claims user and device the token belongs to
 * @param nowMs current time (ms), injectable for tests
 */
export async function signAccessToken(secret: string, claims: AccessClaims, nowMs: number): Promise<string> {
  const payload = stringToBase64Url(
    JSON.stringify({
      u: claims.userId,
      d: claims.deviceId,
      e: Math.floor(nowMs / 1000) + ACCESS_TOKEN_TTL_SECONDS,
    }),
  );
  return `at1.${payload}.${await sign(secret, `at1.${payload}`)}`;
}

/**
 * Check an access token's signature and expiry.
 * @returns the claims, or null when the token is malformed, forged or expired.
 */
export async function verifyAccessToken(secret: string, token: string, nowMs: number): Promise<AccessClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "at1") return null;
  const [, payload, signature] = parts as [string, string, string];
  const expected = await sign(secret, `at1.${payload}`);
  if (!timingSafeEqual(expected, signature)) return null;
  try {
    const data = JSON.parse(base64UrlToString(payload)) as { u?: string; d?: string; e?: number };
    if (typeof data.u !== "string" || typeof data.d !== "string" || typeof data.e !== "number") return null;
    if (data.e * 1000 < nowMs) return null;
    return { userId: data.u, deviceId: data.d };
  } catch {
    return null;
  }
}

/** Pairing-code alphabet: no 0/O, 1/I/L or U, so codes are easy to read and type. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A fresh pairing code, formatted "XXXX-XXXX". */
export function newPairingCode(): string {
  // Rejection sampling keeps every character equally likely.
  const out: string[] = [];
  while (out.length < 8) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 240 && out.length < 8) out.push(CODE_ALPHABET[b % 30]!);
    }
  }
  return `${out.slice(0, 4).join("")}-${out.slice(4).join("")}`;
}

/**
 * Normalize what a person typed: upper-case and drop dashes/spaces, so
 * "k7qx m2pd" matches "K7QX-M2PD". Codes are stored hashed in this form.
 */
export function normalizePairingCode(input: string): string {
  return input.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

/** Everything Aura needs to connect, as carried by the QR code. */
export interface SetupPayload {
  v: 1;
  url: string;
  clientId: string;
  clientSecret: string;
  code: string;
}

/** Encode the setup payload as "aura1:<base64url JSON>". */
export function encodeSetup(payload: SetupPayload): string {
  return `aura1:${stringToBase64Url(JSON.stringify(payload))}`;
}

/** Decode a setup string (used by tests and by Aura's parser as reference). */
export function decodeSetup(setup: string): SetupPayload | null {
  if (!setup.startsWith("aura1:")) return null;
  try {
    return JSON.parse(base64UrlToString(setup.slice(6))) as SetupPayload;
  } catch {
    return null;
  }
}
