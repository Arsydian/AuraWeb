/**
 * Worker test project. Tests run inside the real Workers runtime (workerd) via
 * @cloudflare/vitest-plugin, with local D1, R2 and Queues bindings and every
 * D1 migration applied before tests.
 */
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineProject } from "vitest/config";

export default defineProject(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only values. Access settings match test/worker/helpers/access.ts,
          // which plays the role of Cloudflare Access by signing its own tokens.
          bindings: {
            TEST_MIGRATIONS: migrations,
            ACCESS_TEAM_DOMAIN: "test.cloudflareaccess.com",
            ACCESS_AUD: "aud-main",
            PUBLIC_URL: "https://books.test",
            ADMIN_EMAILS: "admin@example.com",
            TOKEN_SIGNING_KEY: "test-signing-key-0123456789abcdef0123456789",
            AURA_SERVICE_TOKEN_ID: "test-client-id.access",
            AURA_SERVICE_TOKEN_SECRET: "test-client-secret",
            // Blank out anything a developer's .dev.vars might contain.
            DEV_EMAIL: "",
            POSTLET_URL: "",
            POSTLET_API_KEY: "",
            POSTLET_FROM_ADDRESS: "",
            POSTLET_ACCESS_CLIENT_ID: "",
            POSTLET_ACCESS_CLIENT_SECRET: "",
          },
        },
      }),
    ],
    test: {
      name: "worker",
      include: ["test/worker/**/*.test.ts", "test/shared/**/*.test.ts"],
      setupFiles: ["./test/worker/apply-migrations.ts"],
    },
  };
});
