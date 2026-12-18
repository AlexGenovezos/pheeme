import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.mjs", "workers/**/*.test.ts"],
    environment: "jsdom",
    // Reuse workers in CI, with a fresh VM context per file. Recycle workers to bound
    // the module cache retained across contexts. Keep local watch runs on Vitest's default.
    pool: process.env.CI ? "vmThreads" : "forks",
    vmMemoryLimit: "512MB",
    setupFiles: ["src/test/setup.ts"],
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/test/**", "src/**/*.test.*", "src/main.tsx", "src/vite-env.d.ts"],
      // lcov is for editors; CI reads only the summary.
      reporter: process.env.CI ? ["text-summary"] : ["text-summary", "lcov"],
      // About 1.5 points under the measured 85.5% (2026-11-16), so a drop in coverage fails CI.
      thresholds: { lines: 84 },
    },
  },
});
