import { defineConfig } from "@playwright/test";
import fixed from "./playwright.quality.config.ts";

/** Explicit harness acceptance tests, not extra journeys in the nightly discovery budget. */
export default defineConfig({
  ...fixed,
  testMatch: "fixed-verification.spec.ts",
  timeout: 900_000,
});
