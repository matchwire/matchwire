import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { z } from "zod";

const workflow = (name: string) =>
  parse(readFileSync(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
test("the daily producers take the start's receipt through consume-start and never start themselves, and fixed-quality runs the fixed journey", () => {
  const harness = workflow("harness-tests"),
    job = harness.jobs["quality-daily-ui"];
  // A skipped job is green: the UI producer runs in the manual and the daily mode.
  assert.ok(job.if.includes("inputs.mode == 'quality-ui'"));
  assert.ok(job.if.includes("inputs.mode == 'quality-daily'"));
  // The manual trial's purposes, spelled as `helpers/quality-ui-cli.ts` spells the ones it parses.
  assert.deepEqual(harness.on.workflow_dispatch.inputs.ui_purpose.options, ["chat", "interview"]);
  const steps = z.array(z.record(z.string(), z.unknown())).parse(job.steps);
  const explore = steps.find((step) => step.id === "explore");
  assert.ok(String(explore?.run).includes('quality:ui "$UI_MODE"'));
  assert.equal(
    z.record(z.string(), z.string()).parse(explore?.env).MW_UI_PURPOSE,
    "${{ inputs.ui_purpose }}",
  );
  const start = harness.jobs["quality-daily-start"];
  assert.ok(
    start.steps.some((step: { run?: string }) => step.run?.endsWith("quality-daily-cli.ts start")),
  );
  for (const id of ["quality-actor", "quality-daily-ui"]) {
    const producer = harness.jobs[id];
    const consume = producer.steps.find((step: { id?: string }) => step.id === "consume");
    assert.ok(consume.run.endsWith("quality-daily-cli.ts consume-start"));
    assert.equal(consume.env.SOURCE_RECEIPT, "${{ needs.quality-daily-start.outputs.receipt }}");
    assert.ok(
      !producer.steps.some((step: { run?: string }) =>
        step.run?.endsWith("quality-daily-cli.ts start"),
      ),
    );
  }
  assert.ok(
    workflow("e2e").jobs["fixed-quality"].steps.some(
      (step: { run?: string }) => step.run === "pnpm --filter @matchwire/web-e2e quality:fixed",
    ),
  );
});
