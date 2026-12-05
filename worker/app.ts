/**
 * The HTTP application: one Hono app serving the JSON API under /api/v1.
 *
 * Static web-player files never reach this code — Cloudflare serves them from
 * the assets store (wrangler.jsonc "assets"). Only /api/* runs the Worker.
 *
 * Request flow for every API call:
 *   1. securityHeaders  — CSP and friends on every response
 *   2. authenticate     — Access JWT (+ Aura device token) → user and role
 *   3. route handler    — validated by its Zod schema; permissions checked per route
 *   4. onError          — ApiError → JSON error body; anything else → 500
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import type { Env } from "./env";
import type { AuthContext } from "./auth/identity";
import { ApiError, errorBody } from "./lib/errors";

/** Hono environment type shared by every router. */
export type AppEnv = {
  Bindings: Env;
  Variables: {
    /** Who is calling and with which role; set by the authenticate middleware. */
    auth: AuthContext;
  };
};

/** Create a router with the shared validation-error behaviour. */
export function createRouter() {
  return new OpenAPIHono<AppEnv>({
    // Turn Zod validation failures into our standard 400 body instead of
    // Hono's default ZodError dump.
    defaultHook: (result, c) => {
      if (!result.success) {
        const issue = result.error.issues[0];
        const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
        return c.json(errorBody("bad_request", `${where}${issue?.message ?? "Invalid request"}`), 400);
      }
    },
  });
}

/**
 * Security headers for API responses. The SPA's own headers come from
 * public/_headers (served by the assets store).
 */
export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "same-origin");
  h.set("X-Frame-Options", "DENY");
  // API responses are data, never documents: forbid everything.
  if (!h.has("Content-Security-Policy")) {
    h.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  }
  // Personal data: never let a shared cache keep it.
  if (!h.has("Cache-Control")) h.set("Cache-Control", "private, no-store");
};

/** Build the full application. Routers are registered in worker/api/v1/index.ts. */
export function createApp(registerV1: (v1: OpenAPIHono<AppEnv>) => void) {
  const app = createRouter();

  app.use("*", securityHeaders);

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json(errorBody(err.code, err.message), err.status as 400);
    }
    // Unexpected failure: log it for Workers Logs, but don't leak internals.
    console.error(
      JSON.stringify({ event: "unhandled_error", path: c.req.path, error: String(err), stack: (err as Error)?.stack }),
    );
    return c.json(errorBody("internal", "Something went wrong"), 500);
  });

  app.notFound((c) => c.json(errorBody("not_found", "No such endpoint"), 404));

  const v1 = createRouter();
  registerV1(v1);
  app.route("/api/v1", v1);

  return app;
}
