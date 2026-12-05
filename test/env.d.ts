/**
 * Types for `env` from "cloudflare:workers" inside Worker tests: the Worker's
 * own bindings plus the test-only migrations binding (vitest.worker.config.ts).
 * (A global script file: interfaces can't extend an inline import type, so the
 * Worker's Env is aliased first.)
 */
type WorkerEnv = import("../worker/env").Env;

declare namespace Cloudflare {
  interface Env extends WorkerEnv {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
