/**
 * Registers every /api/v1 route and the OpenAPI document.
 *
 * Order matters: `authenticate` runs before every route except the few open
 * paths it skips itself (health, and the service-token-only auth endpoints).
 */
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv } from "../../app";
import { authenticate } from "../../auth/identity";
import { registerAuthRoutes } from "./auth";
import { registerCatalogRoutes } from "./catalog";
import { registerDeviceRoutes } from "./devices";
import { registerEditingRoutes } from "./editing";
import { registerLibraryRoutes } from "./library";
import { registerUploadRoutes } from "./uploads";
import { registerMeRoutes } from "./me";
import { registerPodcastRoutes } from "./podcasts";
import { registerProgressRoutes } from "./progress";
import { registerStreamRoutes } from "./stream";
import { registerUserRoutes } from "./users";

export function registerV1(v1: OpenAPIHono<AppEnv>) {
  // Liveness check (still behind Access at the edge).
  v1.get("/health", (c) => c.json({ ok: true }));

  v1.use("*", authenticate);

  registerAuthRoutes(v1);
  registerMeRoutes(v1);
  registerDeviceRoutes(v1);
  registerUserRoutes(v1);
  registerCatalogRoutes(v1);
  registerEditingRoutes(v1);
  registerStreamRoutes(v1);
  registerProgressRoutes(v1);
  registerLibraryRoutes(v1);
  registerUploadRoutes(v1);
  registerPodcastRoutes(v1);

  // Machine-readable contract for the web app and Aura's Dart client.
  v1.openAPIRegistry.registerComponent("securitySchemes", "accessJwt", {
    type: "apiKey",
    in: "header",
    name: "Cf-Access-Jwt-Assertion",
    description: "Added by Cloudflare Access after Google sign-in (browsers send the CF_Authorization cookie).",
  });
  v1.openAPIRegistry.registerComponent("securitySchemes", "serviceToken", {
    type: "apiKey",
    in: "header",
    name: "CF-Access-Client-Id",
    description: "Aura sends CF-Access-Client-Id and CF-Access-Client-Secret (the aura-app service token).",
  });
  v1.openAPIRegistry.registerComponent("securitySchemes", "deviceToken", {
    type: "http",
    scheme: "bearer",
    description: "Per-device access token from POST /auth/pair or /auth/refresh.",
  });
  v1.doc31("/openapi.json", OPENAPI_CONFIG);
}

/** Top-level OpenAPI fields (also used by `npm run openapi`). */
export const OPENAPI_CONFIG = {
  openapi: "3.1.0",
  info: {
    title: "AuraWeb API",
    version: "1.0.0",
    description: "Audiobook and podcast library for the web player and the Aura app.",
  },
  servers: [{ url: "/api/v1" }],
  // Either an Access sign-in (browser), or the service token plus a device token (Aura).
  // Typed explicitly: TypeScript would otherwise infer a union OpenAPI rejects.
  security: [{ accessJwt: [] }, { serviceToken: [], deviceToken: [] }] as Array<Record<string, string[]>>,
};
