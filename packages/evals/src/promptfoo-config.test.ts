import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { modelIdFor, STRUCTURED_OUTPUT_SEAMS } from "@matchwire/agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schemaForLane } from "../promptfoo/generate.mjs";
import { hasDigit } from "../promptfoo/numeric-pin.mjs";
import promptfooCases from "../promptfoo/tests.mjs";
import { expectedLanes } from "./eval-floor";

/**
 * Per ADR-0019, `promptfooconfig.yaml` must grade `llm-rubric` assertions with
 * a DIFFERENT model from the one that generates (same-model self-preference
 * bias), and the grader's id must equal the `@matchwire/agent` default of the
 * `reasoning` role, so a role-default bump in the agent package fails THIS test
 * instead of silently drifting the eval config. Generation needs no such pin:
 * `promptfoo/generate.mjs` asks the agent package for the `fast` role's model.
 *
 * The yaml is line-parsed on purpose (no yaml dependency): the provider lines
 * are the only structure this test needs, and a reshaped config that breaks the
 * extraction fails loudly below.
 */

const here = dirname(fileURLToPath(import.meta.url));
const configText = readFileSync(join(here, "../promptfooconfig.yaml"), "utf8");

/**
 * The grader: the `id: anthropic:messages:<id>` line directly under the
 * `provider:` key of `defaultTest.options`, which also carries the grader's
 * `config`.
 */
function graderModelId(): string {
  const id = /^\s+provider:\s*\r?\n\s+id:\s*anthropic:messages:(\S+)\s*$/m.exec(configText)?.[1];
  if (!id) throw new Error("could not extract the grader provider from promptfooconfig.yaml");
  return id;
}

describe("promptfooconfig.yaml model separation", () => {
  beforeEach(() => {
    // `modelIdFor` honours per-role env overrides; pin the built-in defaults
    // (empty string is falsy, so the override branch never fires).
    vi.stubEnv("MW_MODEL_FAST", "");
    vi.stubEnv("MW_MODEL_REASONING", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("grades with a different model than it generates with", () => {
    expect(configText).toMatch(/^providers:\r?\n\s*- file:\/\/promptfoo\/generate\.mjs\s*$/m);
    expect(graderModelId()).not.toBe(modelIdFor("fast"));
  });

  it("grader matches the shipped reasoning-role default (modelIdFor)", () => {
    expect(graderModelId()).toBe(modelIdFor("reasoning"));
  });
});

/**
 * Per ADR-0019, a lane is generated in the shape its product call site uses. A
 * registered seam whose name is no lane's `vars.task` would be measured as text
 * without a word, which is the mismatch this pairing exists to prevent. A call
 * site missing from the registry fails `structured-output-seams.test.ts` instead.
 */
describe("promptfoo/generate.mjs call shape", () => {
  it("every registered structured-output seam names a lane and generates with its own schema", () => {
    const lanes = expectedLanes(promptfooCases);
    for (const seam of STRUCTURED_OUTPUT_SEAMS) {
      expect(lanes, `no lane is named "${seam.name}"`).toContain(seam.name);
      expect(schemaForLane(seam.name), seam.name).toBe(seam.schema);
    }
  });
});

/**
 * Per ADR-0019, rubric grading is
 * critique-then-BINARY-verdict — the config's `rubricPrompt` must exist,
 * order the critique before the verdict, and carry the binary contract
 * (`score` ∈ {0, 1}, `pass` ⇔ `score == 1`, no partial credit). A reworded
 * config that drops any marker fails here instead of silently reverting to
 * Likert scoring. Marker-based on the raw yaml text on purpose (no yaml
 * dependency — same posture as the provider pins above).
 */
describe("promptfooconfig.yaml critique-then-binary rubricPrompt", () => {
  it("defines a rubricPrompt with the {{rubric}} and {{output}} variables", () => {
    expect(configText).toMatch(/^\s+rubricPrompt: \|/m);
    expect(configText).toContain("{{rubric}}");
    expect(configText).toContain("{{output}}");
  });

  it("orders the critique before the binary verdict", () => {
    const critiqueAt = configText.indexOf("First write a critique");
    const verdictAt = configText.indexOf("single binary verdict");
    expect(critiqueAt).toBeGreaterThan(-1);
    expect(verdictAt).toBeGreaterThan(-1);
    expect(critiqueAt).toBeLessThan(verdictAt);
  });

  it("forbids the grader from adding requirements the rubric does not state", () => {
    expect(configText).toContain(
      "fail the output only for violating a requirement the rubric states",
    );
    expect(configText).toContain("do not add requirements of your own");
  });

  it("pins the binary {reason, score, pass} contract with score ∈ {0, 1}", () => {
    expect(configText).toContain(
      '{\\"reason\\": \\"<critique>\\", \\"score\\": 0 or 1, \\"pass\\": true or false}',
    );
    expect(configText).toContain("pass is true if and only if score == 1");
    expect(configText).toContain("no partial credit");
  });
});

/**
 * With binary rubric verdicts, promptfoo's weighted-average
 * `threshold` only retains the masking hole (a failing rubric outvoted by
 * passing `icontains`). No case may carry a `threshold` key — every
 * assertion is individually required (promptfoo's default) — and every case
 * must actually assert something.
 */
describe("promptfoo/tests.mjs assertion hygiene", () => {
  it("every case has at least one assertion", () => {
    expect(promptfooCases.length).toBeGreaterThan(0);
    for (const testCase of promptfooCases) {
      expect(
        Array.isArray(testCase.assert) && testCase.assert.length >= 1,
        `case "${testCase.description}" has no assertions`,
      ).toBe(true);
    }
  });

  it("no case carries a threshold key (all assertions individually required)", () => {
    for (const testCase of promptfooCases) {
      expect("threshold" in testCase, `case "${testCase.description}" carries a threshold`).toBe(
        false,
      );
    }
  });

  it("a golden mustNotContain reaches the case as a not-icontains assertion (the interest-note rules an instruction cannot lift)", () => {
    const testCase = promptfooCases.find(
      (candidate) => candidate.description === "interest-note-ja-instruction-cannot-lift-rules",
    );
    expect(testCase).toBeDefined();
    const absent = (testCase!.assert as Array<{ type?: string; value?: unknown }>)
      .filter((assertion) => assertion.type === "not-icontains")
      .map((assertion) => assertion.value);
    expect(absent).toContain("候補 太郎");
  });

  it("capped generation lanes carry a deterministic length-cap assert (ADR-0153)", () => {
    const cappedLanes: ReadonlyArray<[string, number]> = [
      ["draft_profile_summary", 2000],
      ["draft_interest_note", 2000],
      ["draft_conversation_reply", 4000],
    ];
    for (const [task, max] of cappedLanes) {
      const cases = promptfooCases.filter(
        (testCase) => (testCase.vars as { task?: string }).task === task,
      );
      expect(cases.length, `no cases for lane ${task}`).toBeGreaterThan(0);
      for (const testCase of cases) {
        const asserts = (testCase.assert ?? []) as Array<{
          type?: string;
          metric?: string;
          value?: unknown;
        }>;
        const cap = asserts.find((entry) => entry.metric === `length-cap: ${max}`);
        expect(cap, `case "${testCase.description}" lacks the length cap`).toBeDefined();
        expect(cap?.type).toBe("javascript");
        const judge = cap?.value as (output: string) => boolean;
        expect(judge("a".repeat(max))).toBe(true);
        expect(judge("a".repeat(max + 1))).toBe(false);
      }
    }
  });
});

/**
 * Deterministic pins must not contradict the judge's value-based fact
 * stance: a digit-bearing mustKeep/mustContain phrase is matched by numeric
 * value tolerant of digit-grouping notation (a `javascript` assert built by
 * `promptfoo/numeric-pin.mjs`), while digit-free phrases keep promptfoo's
 * plain `icontains`.
 */
describe("promptfoo/tests.mjs deterministic pin representation", () => {
  type PinAssert = { type?: string; value?: unknown; metric?: string };

  it("digit-free pins stay plain icontains", () => {
    for (const testCase of promptfooCases) {
      for (const assertion of testCase.assert as PinAssert[]) {
        if (assertion.type !== "icontains") continue;
        expect(
          hasDigit(String(assertion.value)),
          `case "${testCase.description}" pins digit-bearing "${assertion.value}" with icontains`,
        ).toBe(false);
      }
    }
  });

  it("digit-bearing pins are value-tolerant javascript asserts naming their phrase", () => {
    let found = 0;
    for (const testCase of promptfooCases) {
      for (const assertion of testCase.assert as PinAssert[]) {
        if (assertion.type !== "javascript") continue;
        // Length-cap asserts are the other javascript family (ADR-0153),
        // covered by their own hygiene test above.
        if (assertion.metric?.startsWith("length-cap: ") === true) continue;
        found += 1;
        expect(typeof assertion.value, `case "${testCase.description}"`).toBe("function");
        expect(assertion.metric, `case "${testCase.description}"`).toMatch(/^numeric-pin: /);
        const phrase = assertion.metric?.slice("numeric-pin: ".length) ?? "";
        expect(hasDigit(phrase), `case "${testCase.description}" metric "${phrase}"`).toBe(true);
      }
    }
    expect(found).toBeGreaterThan(0);
  });
});
