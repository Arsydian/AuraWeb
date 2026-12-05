/**
 * Root Vitest config. Two projects run side by side:
 *   - worker: runs inside workerd with local D1, R2 and Queues (Worker + shared code)
 *   - ui: runs in jsdom (Preact components and browser-only player logic)
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["./vitest.worker.config.ts", "./vitest.ui.config.ts"],
  },
});
