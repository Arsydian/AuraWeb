/**
 * Byte, base64 and hashing helpers used by JWT handling, token hashing and
 * id generation. Only standard Web APIs, so they run in Workers, browsers and
 * Node alike.
 */

/** Decode standard or URL-safe base64 (padding and whitespace optional). */
export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Encode bytes as unpadded base64url, the encoding used by JWTs. */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  // Chunked to avoid call-stack limits on large arrays.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Encode a UTF-8 string as base64url. */
export function stringToBase64Url(text: string): string {
  return bytesToBase64Url(new TextEncoder().encode(text));
}

/** Decode base64url to a UTF-8 string. */
export function base64UrlToString(input: string): string {
  return new TextDecoder().decode(base64ToBytes(input));
}

/**
 * Copy bytes into a fresh ArrayBuffer-backed array. WebCrypto's TypeScript
 * types reject views over SharedArrayBuffer, so we hand it plain buffers.
 */
export function toBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

/** Lower-case hex encoding. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** SHA-256 of a UTF-8 string, as hex. Used to store tokens and codes as hashes. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Constant-time comparison of two strings, so token checks don't leak how many
 * leading characters matched through timing.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  // Compare against itself when lengths differ so the loop length doesn't depend on input.
  const other = ab.length === bb.length ? bb : ab;
  let diff = ab.length === bb.length ? 0 : 1;
  for (let i = 0; i < ab.length; i++) diff |= ab[i]! ^ other[i]!;
  return diff === 0;
}
