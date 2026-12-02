import { defineConfig } from "vitest/config";
import { maxWorkers, quarantined, reporters } from "../../tools/vitest.shared";

/** The matrix's own logic (generation, constraints), not the scenarios: those run in Playwright. */
export default defineConfig({
  test: { root: import.meta.dirname, include: ["*.test.ts"], exclude: quarantined(import.meta.dirname), maxWorkers, reporters },
});
