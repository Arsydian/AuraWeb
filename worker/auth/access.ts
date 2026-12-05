/**
 * Cloudflare Access (Zero Trust) token verification.
 *
 * Access sits in front of books.phnxlabs.dev and only lets two kinds of caller
 * through: household Google accounts (browser) and the Aura service token. As
 * defence in depth, the Worker also verifies the signed JWT Access attaches to
 * each request (`Cf-Access-Jwt-Assertion` header, or the `CF_Authorization`
 * cookie), so the API stays closed even if Access were misconfigured.
 *
 * Checks: RS256 signature against the team's public keys, audience (AUD tag),
 * issuer and expiry. Adapted from bg.phnxlabs, extended for service tokens.
 */
import { base64ToBytes, base64UrlToString, toBuffer } from "../lib/bytes";

/** Who Access says is calling. */
export type AccessIdentity =
  /** A person who signed in with Google. */
  | { kind: "user"; email: string; expires: number }
  /** A client presenting a service token (Aura). clientId is the token's Client ID. */
  | { kind: "service"; clientId: string; expires: number };

interface Jwks {
  keys: Array<JsonWebKey & { kid?: string }>;
}

interface JwtPayload {
  aud?: string | string[];
  email?: string;
  /** Present on service-token tokens: the service token's Client ID. */
  common_name?: string;
  exp?: number;
  nbf?: number;
  iss?: string;
}

export interface VerifyOptions {
  /** e.g. "phnxlabs.cloudflareaccess.com" */
  teamDomain: string;
  /** Accepted AUD tags. */
  audiences: string[];
  now: number;
  fetchFn: typeof fetch;
  /** Tests can supply keys directly instead of fetching them. */
  jwks?: Jwks;
}

export class AccessError extends Error {}

/** Cache of the team's signing keys per isolate (keys rotate rarely). */
const jwksCache = new Map<string, { jwks: Jwks; fetchedAt: number }>();
const JWKS_TTL_MS = 60 * 60_000;

/** Fetch (or reuse) the team's public signing keys. */
async function getJwks(options: VerifyOptions, forceRefresh: boolean): Promise<Jwks> {
  if (options.jwks) return options.jwks;
  const cached = jwksCache.get(options.teamDomain);
  if (cached && !forceRefresh && options.now - cached.fetchedAt < JWKS_TTL_MS) return cached.jwks;
  const response = await options.fetchFn(`https://${options.teamDomain}/cdn-cgi/access/certs`);
  if (!response.ok) throw new AccessError(`Could not load Access keys (${response.status})`);
  const jwks = (await response.json()) as Jwks;
  jwksCache.set(options.teamDomain, { jwks, fetchedAt: options.now });
  return jwks;
}

/**
 * Verify an Access JWT and return the identity it carries.
 * @throws AccessError when the token is missing, malformed, expired or not for this app.
 */
export async function verifyAccessJwt(token: string, options: VerifyOptions): Promise<AccessIdentity> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("Malformed token");
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

  let header: { kid?: string; alg?: string };
  let payload: JwtPayload;
  try {
    header = JSON.parse(base64UrlToString(headerB64));
    payload = JSON.parse(base64UrlToString(payloadB64));
  } catch {
    throw new AccessError("Malformed token");
  }
  if (header.alg !== "RS256") throw new AccessError("Unexpected algorithm");

  // Find the signing key; refetch once in case keys were rotated.
  let jwks = await getJwks(options, false);
  let jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk && !options.jwks) {
    jwks = await getJwks(options, true);
    jwk = jwks.keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new AccessError("Unknown signing key");

  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    toBuffer(base64ToBytes(signatureB64)),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  );
  if (!valid) throw new AccessError("Bad signature");

  const nowSec = Math.floor(options.now / 1000);
  if (typeof payload.exp !== "number" || payload.exp < nowSec) throw new AccessError("Token expired");
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) {
    throw new AccessError("Token not yet valid");
  }
  if (payload.iss !== `https://${options.teamDomain}`) throw new AccessError("Wrong issuer");

  const audiences = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  if (!audiences.some((a) => options.audiences.includes(a))) {
    throw new AccessError("Token is for another application");
  }

  const expires = payload.exp * 1000;
  if (payload.email) return { kind: "user", email: payload.email.toLowerCase(), expires };
  // Service-token JWTs carry no email; the Client ID arrives as common_name.
  if (payload.common_name) return { kind: "service", clientId: payload.common_name, expires };
  throw new AccessError("Token has no identity");
}

/** Pull the Access token from the header Access adds, or from its cookie. */
export function accessTokenFromRequest(request: Request): string | null {
  const header = request.headers.get("Cf-Access-Jwt-Assertion");
  if (header) return header;
  const cookie = request.headers.get("Cookie") ?? "";
  const match = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie);
  return match?.[1] ?? null;
}

/** Split the comma-separated ACCESS_AUD variable into a list. */
export function parseAudiences(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
