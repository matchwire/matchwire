import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { fixedJourney } from "../helpers/fixed-quality-journey.ts";
import { QualityResources } from "../../backend/src/testing/quality-resources.ts";
import { PASSWORD, runFixedJourney, type Seat } from "../helpers/fixed-quality-runner.ts";

test("complete replay in fresh worlds and real UI, persistence, browser-egress and lifecycle negatives", async () => {
  const output = await mkdtemp(resolve(tmpdir(), "mw-fixed-verify-"));
  const identities: string[] = [];
  const originalKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sentinel-never-saved";
  const remember = async (seat: Seat) => {
    identities.push(seat.world.database.url);
    await fixedJourney(seat);
    for (const page of [seat.candidate, seat.employer])
      expect(await page.locator("body").innerText()).not.toContain("sentinel-never-saved");
  };
  try {
    const original = await runFixedJourney(resolve(output, "original"), remember);
    expect(original.termination).toBe("passed");
    for (const run of ["replay-one", "replay-two"]) {
      expect(
        (
          await runFixedJourney(
            resolve(output, run),
            remember,
            resolve(output, "original/result.json"),
          )
        ).termination,
      ).toBe("passed");
    }
    expect(new Set(identities).size).toBe(3);
    for (const fault of ["body-id", "form-id", "form-password"] as const) {
      const unsafeOutput = resolve(output, fault);
      expect(
        await runFixedJourney(unsafeOutput, async (seat) => {
          await fixedJourney(seat);
          if (fault === "body-id")
            await seat.candidate.evaluate(
              (id) => document.body.append(id),
              seat.world.candidate.id,
            );
          if (fault === "form-id")
            await seat.candidate.evaluate((id) => {
              const input = document.createElement("input");
              input.value = id;
              document.body.prepend(input);
            }, seat.world.candidate.id);
          if (fault === "form-password")
            await seat.employer.getByTestId("reply-body").fill(PASSWORD);
        }),
      ).toMatchObject({ termination: "environment_error", cleanup: "passed" });
      for (const image of ["candidate.png", "employer.png"])
        await expect(readFile(resolve(unsafeOutput, image))).rejects.toThrow();
    }
    for (const fault of ["ui", "persistence", "browser-egress"] as const) {
      const failing = await runFixedJourney(resolve(output, fault), async (seat) =>
        fixedJourney({
          ...seat,
          check: (id, action) =>
            seat.check(id, async () => {
              await action();
              if (fault === "persistence" && id === "candidate-ai-to-ui") {
                // Plant real drift; the next normal MCP/DB oracle must find it.
                await seat.world.database.pool.query("UPDATE messages SET origin='human'");
              }
              if (id !== "interest") return;
              if (fault === "ui")
                await expect(
                  seat.employer.getByTestId(`room-propose-mutual-${seat.world.job.id}`),
                ).toBeVisible({
                  timeout: 100,
                });
              if (fault === "browser-egress")
                await seat.employer.evaluate(async () => {
                  try {
                    await fetch("https://example.invalid/quality-egress-probe");
                  } catch {
                    /* blocked by context routing */
                  }
                });
            }),
        }),
      );
      expect(failing).toMatchObject({
        termination: "assertion_failure",
        failedCheck: fault === "persistence" ? "employer-ai-to-ui" : "interest",
        cleanup: "passed",
        completedChecks: fault === "persistence" ? 4 : 1,
      });
    }
    const malformed = resolve(output, "malformed.json");
    await writeFile(malformed, JSON.stringify({ ...original, secret: "sentinel-never-saved" }));
    let acquired = false;
    expect(
      (
        await runFixedJourney(
          resolve(output, "invalid"),
          async () => {
            acquired = true;
          },
          malformed,
        )
      ).termination,
    ).toBe("invalid_input");
    expect(acquired).toBe(false);
    expect(
      (await readFile(resolve(output, "invalid/result.json"), "utf8")).includes(
        "sentinel-never-saved",
      ),
    ).toBe(false);
    const timedOut = await runFixedJourney(resolve(output, "timeout"), fixedJourney, undefined, 1);
    expect(timedOut).toMatchObject({ termination: "budget_exhausted", cleanup: "passed" });
    const exhausted = await runFixedJourney(resolve(output, "call-budget"), async ({ world }) => {
      for (let call = 0; call < 41; call++)
        await world.call("candidate", "list_person_interests", { personId: world.candidate.id });
    });
    expect(exhausted).toMatchObject({ termination: "budget_exhausted", cleanup: "passed" });
    const close = QualityResources.prototype.close;
    let injected = false;
    QualityResources.prototype.close = async function () {
      const clean = await close.call(this);
      if (injected) return clean;
      assert.equal(clean, true);
      injected = true;
      return false; // One resource reports failure after its real release.
    };
    try {
      expect(await runFixedJourney(resolve(output, "cleanup-error"), async () => {})).toMatchObject(
        {
          termination: "cleanup_error",
          cleanup: "failed",
        },
      );
    } finally {
      QualityResources.prototype.close = close;
    }
    const cleanupDeadline = Date.now() + 25_000;
    QualityResources.prototype.close = async function () {
      await sleep(Math.max(0, cleanupDeadline + 1500 - Date.now()));
      return close.call(this);
    };
    try {
      expect(
        await runFixedJourney(resolve(output, "cleanup-deadline"), fixedJourney, undefined, 25_000),
      ).toMatchObject({ termination: "budget_exhausted", cleanup: "passed" });
    } finally {
      QualityResources.prototype.close = close;
    }
    const bundle = fileURLToPath(new URL("../../web/build/server/index.js", import.meta.url));
    await rename(bundle, `${bundle}.quality-verification`);
    try {
      expect(
        (await runFixedJourney(resolve(output, "missing-server"), fixedJourney)).termination,
      ).toBe("environment_error");
    } finally {
      await rename(`${bundle}.quality-verification`, bundle);
    }
    console.log(
      "fixed verification: 3 distinct worlds passed; UI/persistence/egress/artifact/deadline/call-budget/cleanup/server negatives refused",
    );
  } finally {
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    await rm(output, { recursive: true, force: true });
  }
});
