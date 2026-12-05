/**
 * Id generation.
 *
 * Catalog ids (items, tracks, people, series, file-only episodes) are derived
 * from stable inputs such as the R2 folder path. Rebuilding the catalog from R2
 * therefore produces the same ids, and listening progress (keyed by item id)
 * stays attached. Everything else gets random ids.
 */
import { sha256Hex } from "./bytes";

/** Crockford-style base32 alphabet: no I, L, O or U, so ids read clearly. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** Random id of `length` base32 characters (default 16 ≈ 80 bits). */
export function randomId(length = 16): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += ALPHABET[b & 31];
  return out;
}

/**
 * Deterministic id from a namespace and value, e.g. stableId("item", folder).
 * 16 base32 characters of SHA-256: collisions are negligible at library scale.
 */
export async function stableId(namespace: string, value: string): Promise<string> {
  const hex = await sha256Hex(`${namespace}:${value}`);
  let out = "";
  for (let i = 0; i < 16; i++) {
    out += ALPHABET[parseInt(hex.slice(i * 2, i * 2 + 2), 16) & 31];
  }
  return out;
}

/** A random secret suitable for refresh tokens and pairing codes (256 bits, base64url). */
export function randomSecret(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const b of raw) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
