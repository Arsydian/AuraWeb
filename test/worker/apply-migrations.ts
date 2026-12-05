/**
 * Apply D1 migrations before Worker tests. Safe to run repeatedly:
 * applyD1Migrations() skips migrations that are already applied.
 */
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
