import { availableParallelism } from "node:os";
import { defineConfig, devices } from "@playwright/test";

const workers = Number(process.env.MW_VRT_FONT_PROBE_WORKERS ?? availableParallelism());
const outputDir = process.env.MW_VRT_FONT_PROBE_OUTPUT;
if (!Number.isInteger(workers) || workers < 2 || !outputDir) {
  throw new Error("VRT font probe requires launcher-provided workers >= 2 and an output directory");
}

export default defineConfig({
  testDir: "./tests/vrt-font",
  testMatch: /font-determinism\.probe\.ts$/,
  fullyParallel: true,
  workers,
  retries: 0,
  reporter: "line",
  outputDir,
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 640, height: 240 },
        deviceScaleFactor: 1,
        locale: "ja-JP",
      },
    },
  ],
});
