/**
 * Vite build for the whole app.
 *
 * - `@preact/preset-vite` compiles the web player's JSX with Preact.
 * - `@tailwindcss/vite` generates the CSS from utility classes.
 * - `@cloudflare/vite-plugin` builds the Worker from wrangler.jsonc and runs it
 *   inside the real Workers runtime during `npm run dev`, so local development
 *   has the same D1, R2 and Queues bindings as production.
 */
import { cloudflare } from "@cloudflare/vite-plugin";
import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import pkg from "./package.json" with { type: "json" };

export default defineConfig({
  plugins: [preact(), tailwindcss(), cloudflare()],
  // Shown on the Settings page (declared in web/env.d.ts).
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  build: {
    // The player is small; keep the warning threshold honest.
    chunkSizeWarningLimit: 350,
  },
});
