/**
 * UI test project: Preact components and browser-only helpers in jsdom.
 */
import preact from "@preact/preset-vite";
import { defineProject } from "vitest/config";

export default defineProject({
  plugins: [preact()],
  test: {
    name: "ui",
    environment: "jsdom",
    include: ["test/ui/**/*.test.{ts,tsx}"],
  },
});
