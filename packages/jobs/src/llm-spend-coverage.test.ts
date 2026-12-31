import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The worker's half of the spend ledger's coverage (ADR-0199): a worker
 * module that can reach a model also spends the attempt. The screens and MCP
 * have their own guard (`apps/web/app/rewrite-seam-guard.test.ts`); this one
 * walks `packages/jobs/src`.
 *
 * The key is the IMPORT, the one thing a module cannot reach a model
 * without: a specifier of `ai`, `@ai-sdk/*` or `@matchwire/agent` (whose
 * functions dial a model inside), plus `telemetrySettings(` as a second
 * witness. A keyed module is covered when it calls the ledger's seam —
 * `spendLlmAttempt(`, or a `spend(` that the same file binds to it
 * (`?? spendLlmAttempt`). Both lists below are pinned by identity, so a NEW
 * keyed module is an edit to this file whether or not it spends.
 *
 * Reach, stated: the unit is the FILE. An unwrapped call added to a module
 * that already spends elsewhere is invisible here, and so is a model reached
 * through a package this key does not name — each module's integration tests
 * count the ledger rows per call.
 */

const srcDir = dirname(fileURLToPath(import.meta.url));

const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** import / export-from / dynamic-import specifiers of the LLM packages. */
const LLM_IMPORT =
  /(?:from|import|require\()\s*\(?["'`](?:ai|@ai-sdk\/[^"'`]*|@matchwire\/agent)["'`]/;

function reachesModel(source: string): boolean {
  const code = withoutComments(source);
  return LLM_IMPORT.test(code) || code.includes("telemetrySettings(");
}

/** Does this source call the ledger's seam? */
function spendsAttempt(source: string): boolean {
  const code = withoutComments(source);
  if (/(?<![\w.])spendLlmAttempt\(/.test(code)) return true;
  return /\?\?\s*spendLlmAttempt\b/.test(code) && /(?<![\w.])spend\(/.test(code);
}

/** The keyed files, and those among them that never spend. */
function unspentModelCallers(files: ReadonlyArray<{ name: string; source: string }>): {
  callers: string[];
  offenders: string[];
} {
  const callers = files.filter((file) => reachesModel(file.source)).map((file) => file.name);
  const offenders = files
    .filter((file) => reachesModel(file.source) && !spendsAttempt(file.source))
    .map((file) => file.name);
  return { callers: callers.sort(), offenders: offenders.sort() };
}

/**
 * Keyed modules that reach no model, each with the LLM-package imports it
 * is allowed — anything more and the excuse no longer holds.
 */
const REACHES_NO_MODEL: Record<string, string[]> = {
  // The failure classifier reads the SDK's error classes and the word for
  // what the provider answered, nothing else.
  "import-source-shared.ts": [
    'import { providerFailureWord } from "@matchwire/agent";',
    'import { APICallError, RetryError } from "ai";',
  ],
};

function productionSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Operator scripts read the ledger; they never dial a model for the service.
      if (path === join(srcDir, "scripts")) continue;
      out.push(...productionSources(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(path);
    }
  }
  return out;
}

describe("the worker's LLM spend coverage", () => {
  const files = productionSources(srcDir).map((path) => ({
    name: relative(srcDir, path).split(sep).join("/"),
    source: readFileSync(path, "utf8"),
  }));

  it("every module that dials a model spends the attempt, and the set of such modules is closed", () => {
    const { callers, offenders } = unspentModelCallers(files);
    expect(offenders).toEqual(Object.keys(REACHES_NO_MODEL));
    expect(callers).toEqual([
      "brief-revision-scan.ts",
      "conversation-reply-draft.ts",
      "import-source-shared.ts",
      "job-fit-scan.ts",
      "match-note-draft.ts",
      "occupation-normalize.ts",
      "process-import-source.ts",
      "process-org-import-source.ts",
    ]);
  });

  it("an excused module imports exactly its allowed names from the LLM packages", () => {
    for (const [name, allowed] of Object.entries(REACHES_NO_MODEL)) {
      const source = files.find((file) => file.name === name)?.source ?? "";
      const llmImports = withoutComments(source)
        .split(/(?<=;)\n/)
        .map((statement) => statement.trim())
        .filter((statement) => LLM_IMPORT.test(statement));
      expect(llmImports, name).toEqual(allowed);
      expect(source.includes("telemetrySettings("), name).toBe(false);
    }
  });

  it("the walk reaches the tree (the sweep is not vacuous)", () => {
    const names = files.map((file) => file.name);
    expect(names).toContain("process-import-source.ts");
    expect(names).toContain("testing/queue-drain.ts");
    expect(names.some((name) => name.startsWith("scripts/"))).toBe(false);
    expect(names.some((name) => name.endsWith(".test.ts"))).toBe(false);
  });
});

describe("unspentModelCallers (the judgement, on planted input)", () => {
  const dial = 'await generateText({ experimental_telemetry: telemetrySettings("x") });';

  it("keys on the import alone — no telemetry, an aliased helper, a model reached inside @matchwire/agent", () => {
    const bare = 'import { generateText } from "ai";\nawait generateText({ prompt });';
    const aliased =
      'import { generateText as g } from "ai";\nimport { telemetrySettings as ts } from "@matchwire/observability";\nawait g({ experimental_telemetry: ts("x") });';
    const inside =
      'import { draftProfileSummary } from "@matchwire/agent";\nawait draftProfileSummary(input);';
    const lazy = 'const { generateText } = await import("ai");';
    const quoted = "const { generateText } = await import(`ai`);";
    const files = [bare, aliased, inside, lazy, quoted].map((source, index) => ({
      name: `planted-${index}.ts`,
      source,
    }));
    const names = files.map((file) => file.name);
    expect(unspentModelCallers(files)).toEqual({ callers: names, offenders: names });
  });

  it("is not satisfied by a local function that merely happens to be named spend", () => {
    const source = `function spend(n: number) {\n  return n;\n}\nspend(1);\n${dial}`;
    expect(unspentModelCallers([{ name: "planted.ts", source }]).offenders).toEqual(["planted.ts"]);
  });

  it("reddens a module that dials a model and never spends", () => {
    expect(unspentModelCallers([{ name: "planted.ts", source: dial }])).toEqual({
      callers: ["planted.ts"],
      offenders: ["planted.ts"],
    });
  });

  it("is not satisfied by the seam's name in a comment or an import alone", () => {
    const source = `import { spendLlmAttempt } from "./llm-spend";\n// spendLlmAttempt(db, …)\n/* spend( */\n${dial}`;
    expect(unspentModelCallers([{ name: "planted.ts", source }]).offenders).toEqual(["planted.ts"]);
  });

  it("is not satisfied by another function whose name merely ends in spend", () => {
    const source = `overspend(1);\nledger.spend(1);\n${dial}`;
    expect(unspentModelCallers([{ name: "planted.ts", source }]).offenders).toEqual(["planted.ts"]);
  });

  it("accepts the seam called by name and the injected spend bound to it", () => {
    const direct = `await spendLlmAttempt(db, args, () => 1);\n${dial}`;
    const injected = `const spend = deps.spend ?? spendLlmAttempt;\nawait spend(db, args, () => 1);\n${dial}`;
    expect(
      unspentModelCallers([
        { name: "a.ts", source: direct },
        { name: "b.ts", source: injected },
      ]),
    ).toEqual({ callers: ["a.ts", "b.ts"], offenders: [] });
  });

  it("ignores a module that never dials a model, and telemetry named only in a comment", () => {
    expect(
      unspentModelCallers([
        { name: "pure.ts", source: "export const x = 1;" },
        { name: "doc.ts", source: "// telemetrySettings( is built elsewhere" },
      ]),
    ).toEqual({ callers: [], offenders: [] });
  });
});
