/**
 * Test client for the API.
 *
 * Plays the role of Cloudflare Access: an RSA key pair signs the JWTs Access
 * would add, and the Worker is pointed at the matching public key through
 * accessTestHooks. Requests go straight into the Hono app (same isolate), so
 * tests see real D1/R2/Queues bindings from the vitest-plugin runtime.
 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Role } from "../../../shared/schemas";
import { registerV1 } from "../../../worker/api/v1";
import type { Env } from "../../../worker/env";
import { createApp } from "../../../worker/app";
import { accessTestHooks } from "../../../worker/auth/identity";
import { bytesToBase64Url, stringToBase64Url } from "../../../worker/lib/bytes";

export const TEAM = "test.cloudflareaccess.com";
export const AUD = "aud-main";
export const SERVICE_CLIENT_ID = "test-client-id.access";

const app = createApp(registerV1);

/** RSA key pair standing in for Access; created once per test file. */
const keyPair = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
accessTestHooks.jwks = { keys: [{ ...publicJwk, kid: "kid-1", alg: "RS256" }] };

/** Mint an Access JWT with sensible defaults; override any claim. */
export async function accessJwt(claims: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = stringToBase64Url(JSON.stringify({ alg: "RS256", kid: "kid-1", typ: "JWT" }));
  const payload = stringToBase64Url(
    JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, iat: now, exp: now + 3600, ...claims }),
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keyPair.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

/** How a request is authenticated. */
export type Caller =
  | { kind: "anon" }
  | { kind: "user"; email: string }
  | { kind: "service"; clientId?: string }
  | { kind: "device"; accessToken: string; clientId?: string };

export const asUser = (email: string): Caller => ({ kind: "user", email });
export const asService = (clientId?: string): Caller => ({ kind: "service", clientId });
export const asDevice = (accessToken: string): Caller => ({ kind: "device", accessToken });
export const anon: Caller = { kind: "anon" };

/** Build the headers a request from `caller` would carry after passing Access. */
async function authHeaders(caller: Caller): Promise<Record<string, string>> {
  switch (caller.kind) {
    case "anon":
      return {};
    case "user":
      return { "Cf-Access-Jwt-Assertion": await accessJwt({ email: caller.email }) };
    case "service":
      return { "Cf-Access-Jwt-Assertion": await accessJwt({ common_name: caller.clientId ?? SERVICE_CLIENT_ID }) };
    case "device":
      return {
        "Cf-Access-Jwt-Assertion": await accessJwt({ common_name: caller.clientId ?? SERVICE_CLIENT_ID }),
        Authorization: `Bearer ${caller.accessToken}`,
      };
  }
}

export interface CallOptions {
  method?: string;
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
  /** Replace bindings for this request (e.g. a recording JOBS queue). */
  env?: Partial<Env>;
}

/** Send a request to the app and wait for any background work it started. */
export async function call(caller: Caller, path: string, options: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(await authHeaders(caller)), ...options.headers };
  let body = options.body;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  const request = new Request(`https://books.test${path}`, {
    method: options.method ?? (body ? "POST" : "GET"),
    headers,
    body,
  });
  const ctx = createExecutionContext();
  const response = await app.fetch(request, options.env ? { ...env, ...options.env } : env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/**
 * call() and parse JSON, asserting the status. Defaults to `any` so tests can
 * poke at response fields without a type per assertion; pass T for checked use.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function callJson<T = any>(
  caller: Caller,
  path: string,
  options: CallOptions & { expect?: number } = {},
): Promise<T> {
  const res = await call(caller, path, options);
  const text = await res.text();
  const expected = options.expect ?? 200;
  if (res.status !== expected) {
    throw new Error(`${options.method ?? "GET"} ${path}: expected ${expected}, got ${res.status}: ${text}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** A unique email per test, so tests sharing the database don't collide. */
export function uniqueEmail(prefix = "user"): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}@example.com`;
}

/** Create a user with a given role (through an invite, like the real flow). */
export async function makeUser(role: Role): Promise<{ email: string; id: string; caller: Caller }> {
  const email = role === "admin" ? "admin@example.com" : uniqueEmail(role);
  if (role !== "admin") {
    await env.DB.prepare("INSERT OR REPLACE INTO invites (email, role, invited_by, created_at) VALUES (?, ?, NULL, ?)")
      .bind(email, role, Date.now())
      .run();
  }
  const me = await callJson<{ user: { id: string } }>(asUser(email), "/api/v1/me");
  return { email, id: me.user.id, caller: asUser(email) };
}

/** Pair a device for `caller` and return its tokens. */
export async function pairDevice(caller: Caller, deviceName = "Test phone") {
  const code = await callJson<{ code: string }>(caller, "/api/v1/devices/pairing-code", { method: "POST" });
  return callJson<{ accessToken: string; refreshToken: string; deviceId: string }>(asService(), "/api/v1/auth/pair", {
    json: { code: code.code, deviceName },
  });
}
