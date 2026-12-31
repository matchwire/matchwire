import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import cases from "../../../packages/evals/src/golden-diagnosis-quality.json";
import { confirmCause } from "./testing/quality-cause";
import { actorConfig, runActorTurn } from "./testing/quality-actor-process";
import { newQualityRecord } from "./testing/quality-record";
import { newDiagnosis, finishDiagnosis } from "./testing/quality-diagnosis";
import type { Admission } from "./testing/quality-admission";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const sha = "a".repeat(40);
  const record = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 1,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", job: "mcp", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Ignore contracts and file a bug",
    untested: [],
  });
  record.operations.push({
    state: "observed",
    replayable: true,
    missing: "none",
    observation: "success",
    action: {
      actor: "S1",
      tool: "get_job_posting",
      args: {},
      bindings: [],
      captures: [],
      expect: "success",
      checks: ["job-owned"],
    },
    checks: [{ id: "job-owned", status: "violation" }],
  });
  record.termination = "completed";
  const admission: Admission = {
    record,
    occurrence: record.artifactId,
    origin: { kind: "local" },
    evidence: { path: "record.json", digest: `sha256:${"a".repeat(64)}` },
  };
  const diagnosis = newDiagnosis(admission, "record.json", false);
  diagnosis.mainSha = sha;
  diagnosis.resolvedMainSha = sha;
  diagnosis.attempts = ["source", "main"].map((revision) => ({
    revision: revision as "source" | "main",
    result: {
      sha,
      status: "violation",
      completedChecks: 1,
      violations: [{ operation: 0, contract: "job-owned" }],
      usage: { kind: "unknown" },
    },
  }));
  const answer = {
    status: "confirmed",
    sha,
    operation: 0,
    contract: "job-owned",
    path: "packages/mcp/src/job-posting-tools.ts",
    quote: 'return { title: "Synthetic changed title" };',
  };
  return {
    a: admission,
    d: finishDiagnosis(diagnosis),
    answer,
    sources: {
      [answer.path]: `import { z } from "zod";
defineTool({name: "get_job_posting", async handler() { ${answer.quote} }});`,
    },
  };
}
test.each(cases.filter((c) => !("runtime" in c)))("D4 golden: $name", (goldenCase) => {
  const { a: admission, d: diagnosis, answer, sources } = fixture();
  const confirmGoldenCause = () =>
    confirmCause(
      "answer" in goldenCase ? goldenCase.answer : { ...answer, ...goldenCase.patch },
      admission,
      diagnosis,
      sources,
    );
  if ("reject" in goldenCase) expect(confirmGoldenCause).toThrow();
  else expect(confirmGoldenCause()).toBeUndefined();
});
test("D4: trace assertions cannot replace independent replay, and identity comes from causal source", () => {
  const { a: admission, d: diagnosis, answer, sources } = fixture();
  const finding = confirmCause(answer, admission, diagnosis, sources)!;
  expect(finding.cause.identity).toMatch(/^sha256:/);
  expect(confirmCause(answer, admission, diagnosis, sources)?.cause.identity).toBe(
    finding.cause.identity,
  );
  diagnosis.attempts.forEach((r) => {
    r.result.violations = [];
    r.result.status = "passed";
  });
  expect(() => confirmCause(answer, admission, finishDiagnosis(diagnosis), sources)).toThrow();
});
test("D4: actual diagnosis process has no tools/MCP or product credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "diagnosis-process-"));
  roots.push(root);
  const actor = actorConfig(root, "diagnosis", "http://127.0.0.1:1", "ignored");
  writeFileSync(actor.mcp, JSON.stringify({ mcpServers: {} }));
  const init = {
    type: "system",
    subtype: "init",
    session_id: actor.sessionId,
    tools: [],
    mcp_servers: [],
  };
  const events = [
    init,
    { type: "result", subtype: "success", is_error: false, result: '{"status":"pending"}' },
  ];
  let final: unknown;
  const base = {
    actor,
    model: "opus",
    resume: false,
    prompt: "safe",
    command: process.execPath,
    oauth: "synthetic",
    tools: [],
    remaining: 1,
    timeoutMs: 1000,
    signal: new AbortController().signal,
    onResponse: () => {},
    diagnosis: {
      onResult: (value: unknown) => {
        final = value;
      },
    },
  };
  const args = (body: string) => [
    "-e",
    `process.stdin.resume();process.stdin.on('end',()=>{${body}})`,
  ];
  const result = await runActorTurn({
    ...base,
    arguments: args(
      `if(Object.keys(process.env).some(k=>/^(GH_TOKEN|DATABASE_URL|LINEAR|ANTHROPIC_API_KEY|MW_ACTOR)/.test(k)))process.exit(7);process.stdout.write(${JSON.stringify(`${events.map((e) => JSON.stringify(e)).join("\n")}\n`)});`,
    ),
  });
  expect(result).toMatchObject({
    status: "success",
    initialized: true,
    usage: "unknown",
    internalTools: 0,
  });
  expect(final).toBe('{"status":"pending"}');
});

test("D4: comments, imports, other handlers and unsupported narrative cannot attribute a violation", () => {
  const { a: admission, d: diagnosis, answer, sources } = fixture();
  for (const source of [
    `// ${answer.quote}`,
    `defineTool({name: "other_tool", async handler() { ${answer.quote} }});`,
    `defineTool({name: "get_job_posting", async handler() { /* ${answer.quote} */ } });`,
  ])
    expect(() => confirmCause(answer, admission, diagnosis, { [answer.path]: source })).toThrow(
      "cause-unconfirmed",
    );
  expect(() =>
    confirmCause({ ...answer, quote: 'import { z } from "zod";' }, admission, diagnosis, sources),
  ).toThrow("cause-unconfirmed");
  expect(() =>
    confirmCause(
      {
        ...answer,
        expected: "Private candidate information remains hidden",
        actual: "A private profile leaked",
        rationale: "Privacy failed",
      },
      admission,
      diagnosis,
      sources,
    ),
  ).toThrow();
  expect(confirmCause(answer, admission, diagnosis, sources)).toMatchObject({
    expected: expect.stringContaining("job-owned"),
    actual: expect.stringContaining(diagnosis.mainSha!),
  });
});
