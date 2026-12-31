import { resolve } from "node:path";
import { test, expect } from "@playwright/test";
import { runFixedJourney } from "../helpers/fixed-quality-runner.ts";
import { fixedJourney } from "../helpers/fixed-quality-journey.ts";

test("Fixed MCP/UI quality journey", async () => {
  const output = resolve(process.env.MW_QUALITY_OUTPUT ?? "../../artifacts/quality-fixed");
  const result = await runFixedJourney(output, fixedJourney, process.env.MW_QUALITY_REPLAY);
  expect(result, "sanitized result.json is the replay artifact").toMatchObject({
    termination: "passed",
    cleanup: "passed",
  });
});
