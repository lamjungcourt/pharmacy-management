import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

// RC3: `npm test` reads TEST_DATABASE_URL from .env.test when present (works the same on
// Windows, macOS and Linux — no shell-specific environment syntax needed).
if (!process.env.TEST_DATABASE_URL && existsSync(".env.test")) process.loadEnvFile(".env.test");

// Integration tests run against a real, disposable PostgreSQL database named by
// TEST_DATABASE_URL (it must contain "test"; it is wiped and re-migrated on every run).
export default defineConfig({
  // Server components (the root layout) are imported by the page-access tests.
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.{ts,tsx}"],
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/setup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
