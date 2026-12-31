import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./quality",
  testMatch: "fixed-journey.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 330_000,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: { locale: "en-US", trace: "off", video: "off", screenshot: "off", serviceWorkers: "block" },
});
