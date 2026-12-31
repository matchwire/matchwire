import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { QualityBrowserOwner } from "./quality-browser-owner.ts";
import {
  CHECKS,
  QualityJourneyBudgetError,
  PLAN,
  parseReplay,
  type Check,
  type JourneyResult,
} from "../../backend/src/testing/quality-fixed-record.ts";
import { QualityResources } from "../../backend/src/testing/quality-resources.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const PASSWORD = "staff-e2e-password-123";
// Existing synthetic credential hash; never a user's credential.
const passwordHash =
  "cbd502aadcd08ca6a17c2d047c2fa166:137686a83ee4e5440858233d35011911277dfde83e49c2c1ed29fed8e084243d58bf7aa51a8f8d09dbc2a909b9dc7867ae5b4d32fab8d15e51588d0e6df12de7";
type World = NonNullable<
  Awaited<
    ReturnType<typeof import("../../backend/src/testing/quality-world.ts").createQualityWorld>
  >["journey"]
>;
export type Seat = {
  world: World;
  candidate: Page;
  employer: Page;
  check: (id: Check, action: () => Promise<void>) => Promise<void>;
};

function setTestDatabaseEnv() {
  const baseDb = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(baseDb.hostname, "127.0.0.1");
  baseDb.searchParams.set("connectionTimeoutMillis", "5000");
  baseDb.searchParams.set("statement_timeout", "30000");
  baseDb.searchParams.set("lock_timeout", "5000");
  process.env.DATABASE_URL = baseDb.toString();
  process.env.MW_TEST_DB_KEY = `fj${randomBytes(6).toString("hex")}`;
}

function restoreTestDatabaseEnv(
  previousDatabaseUrl: string | undefined,
  previousDatabaseKey: string | undefined,
) {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousDatabaseKey === undefined) delete process.env.MW_TEST_DB_KEY;
  else process.env.MW_TEST_DB_KEY = previousDatabaseKey;
}

/** Finite run: resources stay owned until the action has settled, even after its deadline. */
export async function runFixedJourney(
  output: string,
  journey: (seat: Seat) => Promise<void>,
  replay?: string,
  budgetMs = 300_000,
): Promise<JourneyResult> {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const result: JourneyResult = {
    plan: PLAN,
    sourceSha: sha,
    executionSha: sha,
    requestedChecks: CHECKS.length,
    completedChecks: 0,
    failedCheck: null,
    termination: "initializing",
    cleanup: "pending",
  };
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousDatabaseKey = process.env.MW_TEST_DB_KEY;
  await mkdir(output, { recursive: true });
  for (const name of ["candidate.png", "employer.png"])
    await rm(resolve(output, name), { force: true });
  const checkpoint = () =>
    writeFile(resolve(output, "result.json"), `${JSON.stringify(result, null, 2)}\n`, {
      mode: 0o600,
    });
  await checkpoint();
  if (replay) {
    try {
      assert.ok((await stat(replay)).size <= 64 * 1024);
      const raw = await readFile(replay);
      assert.ok(raw.length <= 64 * 1024);
      result.sourceSha = parseReplay(JSON.parse(raw.toString())).sourceSha;
    } catch {
      result.termination = "invalid_input";
      result.cleanup = "passed";
      await checkpoint();
      return result;
    }
  }
  let world:
    | Awaited<
        ReturnType<typeof import("../../backend/src/testing/quality-world.ts").createQualityWorld>
      >
    | undefined;
  let databaseHarness: typeof import("@matchwire/db/testing") | undefined;
  const resources = new QualityResources();
  let expired = false;
  assert.ok(Number.isInteger(budgetMs) && budgetMs > 0 && budgetMs <= 300_000);
  const deadline = Date.now() + budgetMs;
  const controller = new AbortController();
  const owner = new QualityBrowserOwner({
    deadline,
    signal: controller.signal,
    locale: "en-US",
    timezoneId: PLAN.timeZone,
  });
  const timer = setTimeout(() => {
    expired = true;
    // Interrupt browser waits and the server. The awaited action then settles before DB cleanup.
    controller.abort();
  }, budgetMs);
  try {
    setTestDatabaseEnv();
    databaseHarness = await import("@matchwire/db/testing");
    const ownedHarness = databaseHarness;
    resources.add(() => ownedHarness.dropTestDatabases());
    if (expired) throw new Error("quality deadline");
    await databaseHarness.buildTemplateDatabase();
    if (expired) throw new Error("quality deadline");
    const { createQualityWorld } = await import("../../backend/src/testing/quality-world.ts");
    world = await createQualityWorld({ browserJourney: { passwordHash } });
    const ownedWorld = world;
    resources.add(() => ownedWorld.close());
    assert.ok(world.journey);
    resources.add(async () => {
      if (!(await owner.close())) throw new Error("quality browser cleanup failed");
    });
    const origin = await owner.startWeb(world.journey.database.url);
    await owner.startBrowser(origin);
    const candidate = await owner.page(origin),
      employer = await owner.page(origin);
    const check: Seat["check"] = async (id, action) => {
      assert.equal(CHECKS[result.completedChecks], id);
      result.failedCheck = id;
      await checkpoint();
      if (expired) throw new Error("quality deadline");
      await action();
      assert.equal(owner.blocked, false);
      assert.equal(world?.diagnostics().outboundAttempts, 0);
      result.completedChecks++;
      result.failedCheck = null;
      await checkpoint();
    };
    await journey({ world: world.journey, candidate, employer, check });
    assert.equal(result.completedChecks, CHECKS.length);
    // Only the synthetic post-sign-in views are captured; no storage state, trace or network dump.
    for (const page of [candidate, employer]) {
      const values = await page
        .locator('input:visible:not([type="checkbox"]):not([type="radio"]), textarea:visible')
        .evaluateAll((elements) => elements.map((element) => (element as HTMLInputElement).value));
      const selections = await page
        .locator("select:visible")
        .evaluateAll((elements) =>
          elements.flatMap((element) =>
            Array.from((element as HTMLSelectElement).selectedOptions, (option) => option.text),
          ),
        );
      const rendered = [await page.locator("body").innerText(), ...values, ...selections].join(
        "\n",
      );
      assert.doesNotMatch(
        rendered,
        /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i,
      );
      assert.equal(rendered.includes(PASSWORD) || rendered.includes(passwordHash), false);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    await candidate.screenshot({ path: resolve(output, "candidate.png"), fullPage: true });
    await employer.screenshot({ path: resolve(output, "employer.png"), fullPage: true });
    result.termination = "passed";
  } catch (error) {
    result.termination =
      expired || error instanceof QualityJourneyBudgetError
        ? "budget_exhausted"
        : result.failedCheck
          ? "assertion_failure"
          : "environment_error";
  } finally {
    const browserClean = await owner.close();
    result.cleanup = (await resources.close()) && browserClean ? "passed" : "failed";
    if (expired || Date.now() >= deadline) result.termination = "budget_exhausted";
    clearTimeout(timer);
    restoreTestDatabaseEnv(previousDatabaseUrl, previousDatabaseKey);
    if (result.cleanup === "failed") result.termination = "cleanup_error";
    await checkpoint();
  }
  return result;
}
