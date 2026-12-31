import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DEV_LANE_BUDGET_FACTOR, laneBudget } from "./lane-budget.ts";

/** Playwright's own defaults, the production arguments `playwright.config.ts` passes. */
const PLAYWRIGHT_DEFAULT_EXPECT_TIMEOUT_MS = 5_000;
const PLAYWRIGHT_DEFAULT_TEST_TIMEOUT_MS = 30_000;

test("the production lane keeps Playwright's defaults unchanged", () => {
  assert.equal(laneBudget(PLAYWRIGHT_DEFAULT_EXPECT_TIMEOUT_MS, true), 5_000);
  assert.equal(laneBudget(PLAYWRIGHT_DEFAULT_TEST_TIMEOUT_MS, true), 30_000);
});

test("the dev lane takes the one factor over both timeouts", () => {
  assert.equal(DEV_LANE_BUDGET_FACTOR, 3);
  assert.equal(laneBudget(PLAYWRIGHT_DEFAULT_EXPECT_TIMEOUT_MS, false), 15_000);
  assert.equal(laneBudget(PLAYWRIGHT_DEFAULT_TEST_TIMEOUT_MS, false), 90_000);
});
