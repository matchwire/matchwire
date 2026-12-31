import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";
import {
  findAiSdkCallImports,
  findStaleExemptions,
  findTelemetryViolations,
  isSweepTarget,
  listWiredCallSiteFiles,
  passesInjectedTelemetryWhole,
  TELEMETRY_EXEMPT_SCOPES,
  TELEMETRY_FILE_EXEMPTIONS,
  TELEMETRY_PASSTHROUGH_SEAMS,
  type SourceFile,
} from "./telemetry-coverage";

/**
 * The DB-free telemetry-wiring sweep makes an AI SDK
 * call site without `telemetrySettings()` (or with a hand-rolled
 * `experimental_telemetry` literal, or a seam caller that forgot
 * `deps.telemetry`) unmergeable. Runs under `pnpm test` — the PR gate — with
 * no database or network; the behavioral counterpart is the runbook's
 * post-deploy prod-trace confirmation (docs/llm-ops-runbook.md).
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!GENERATED.directories.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (entry.isFile() && !GENERATED.files.has(entry.name)) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

/** Every in-scope real source file, as repo-root-relative POSIX paths. */
function listRealSourcePaths(): string[] {
  const paths: string[] = [];
  for (const layer of ["apps", "packages"]) {
    for (const entry of readdirSync(join(repoRoot, layer), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const dir of ["app", "src"]) {
        let files: string[];
        try {
          files = walk(join(repoRoot, layer, entry.name, dir));
        } catch {
          continue; // the layout dir does not exist for this workspace
        }
        for (const file of files) {
          const path = relative(repoRoot, file).split(sep).join("/");
          if (isSweepTarget(path)) paths.push(path);
        }
      }
    }
  }
  return paths.sort();
}

function readRealSources(): SourceFile[] {
  return listRealSourcePaths().map((path) => ({
    path,
    content: readFileSync(join(repoRoot, path), "utf8"),
  }));
}

// Read sources during collection so a slow first open cannot exhaust a test's timeout.
const REAL_SOURCES = readRealSources();
const REAL_SOURCE_PATHS = REAL_SOURCES.map((source) => source.path);

describe("telemetry-wiring sweep over the real source tree (the PR gate)", () => {
  it("every production AI SDK call site and seam caller is wired via telemetrySettings()", () => {
    expect(findTelemetryViolations(REAL_SOURCES)).toEqual([]);
  });

  it("no exemption or seam-registry entry is stale", () => {
    expect(findStaleExemptions(REAL_SOURCE_PATHS)).toEqual([]);
  });

  it("the sweep scope is non-trivial and finds the known call sites", () => {
    const sources = REAL_SOURCES;
    // Guards against a silent walk regression that would green-wash the gate.
    expect(sources.length).toBeGreaterThan(100);
    const wired = listWiredCallSiteFiles(sources);
    // 4 inline call sites + 3 registered passthrough seams as of 2026-07-19;
    // a drop below the floor means the walk or detector broke, not the tree.
    expect(wired.length).toBeGreaterThanOrEqual(6);
    expect(wired).toContain("apps/web/app/rewrite.server.ts");
    expect(wired).toContain("packages/agent/src/interpret-search-query.ts");
    // The known DI-seam callers stay visible to the seam-caller check.
    const paths = new Set(sources.map((source) => source.path));
    expect(paths.has("apps/web/app/interpret-query.server.ts")).toBe(true);
  });
});

describe("findTelemetryViolations (fixture-injected)", () => {
  it("rejects an AI SDK call without telemetry and accepts telemetrySettings wiring", () => {
    const unwired: SourceFile = {
      path: "packages/jobs/src/rogue.ts",
      content: 'import { generateText } from "ai";\nawait generateText({ model, prompt });\n',
    };
    expect(findTelemetryViolations([unwired])).toEqual([
      {
        file: "packages/jobs/src/rogue.ts",
        kind: "missing-telemetry",
        functionName: "generateText",
      },
    ]);

    const wired: SourceFile = {
      path: "packages/jobs/src/rogue.ts",
      content:
        'import { generateText } from "ai";\n' +
        'import { telemetrySettings } from "@matchwire/observability";\n' +
        'await generateText({ model, prompt, experimental_telemetry: telemetrySettings("rogue") });\n',
    };
    expect(findTelemetryViolations([wired])).toEqual([]);
  });

  it("detects an AI SDK function in a multi-line import", () => {
    const source: SourceFile = {
      path: "packages/agent/src/rogue.ts",
      content:
        'import {\n  generateText,\n  stepCountIs,\n  type LanguageModel,\n} from "ai";\n' +
        "await generateText({ model, prompt });\n",
    };
    expect(findTelemetryViolations([source])).toEqual([
      {
        file: "packages/agent/src/rogue.ts",
        kind: "missing-telemetry",
        functionName: "generateText",
      },
    ]);
  });

  it("rejects hand-rolled experimental_telemetry that bypasses the record-off default", () => {
    const source: SourceFile = {
      path: "apps/web/app/rogue.server.ts",
      content:
        'import { generateObject } from "ai";\n' +
        "await generateObject({ model, prompt, experimental_telemetry: { isEnabled: true } });\n",
    };
    expect(findTelemetryViolations([source])).toEqual([
      {
        file: "apps/web/app/rogue.server.ts",
        kind: "hand-rolled-telemetry",
        functionName: "generateObject",
      },
    ]);
  });

  it("allows a registered passthrough seam to spread injected telemetry", () => {
    const seam: SourceFile = {
      path: "packages/agent/src/interpret-search-query.ts",
      content:
        'import { generateObject } from "ai";\n' +
        "const call = (deps) => generateObject({ model, prompt, ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }) });\n",
    };
    expect(findTelemetryViolations([seam])).toEqual([]);
  });

  it("rejects a registered seam that rebuilds the injected telemetry instead of passing it whole", () => {
    // A seam's default call: a function of the injected dependencies.
    const seamWith = (body: string, parameter = "deps"): SourceFile => ({
      path: "packages/agent/src/interpret-search-query.ts",
      content: `import { generateObject } from "ai";\nconst call = (${parameter}) => async (input) => { ${body} };\n`,
    });
    const rebuilt: SourceFile[] = [
      // Field by field: every field the seam does not name is gone.
      seamWith(
        "await generateObject({ model, experimental_telemetry: { isEnabled: deps.telemetry.isEnabled, functionId: deps.telemetry.functionId } });",
      ),
      // A spread copy with an override is still a rebuilt object.
      seamWith(
        "await generateObject({ model, experimental_telemetry: { ...deps.telemetry, functionId } });",
      ),
      // A local the file built, under any name.
      seamWith(
        "const telemetry = pick(deps.telemetry); await generateObject({ model, experimental_telemetry: telemetry });",
      ),
      seamWith(
        "const experimental_telemetry = pick(deps.telemetry); await generateObject({ model, experimental_telemetry });",
      ),
      // The rebuild one level up: an object of the file's own that carries a `telemetry`.
      seamWith(
        "const narrowed = { telemetry: deps.telemetry && { isEnabled: deps.telemetry.isEnabled } }; await generateObject({ model, experimental_telemetry: narrowed.telemetry });",
      ),
      seamWith(
        "const narrowed = pick(deps); await generateObject({ model, experimental_telemetry: narrowed.telemetry });",
      ),
      // The parameter itself rebuilt, written through, shadowed or taken apart.
      seamWith(
        "deps = pick(deps); await generateObject({ model, experimental_telemetry: deps.telemetry });",
      ),
      seamWith(
        "deps.telemetry = pick(deps.telemetry); await generateObject({ model, experimental_telemetry: deps.telemetry });",
      ),
      seamWith(
        "{ const deps = pick(input); await generateObject({ model, experimental_telemetry: deps.telemetry }); }",
      ),
      seamWith(
        "await generateObject({ model, experimental_telemetry: telemetry });",
        "{ telemetry }",
      ),
      seamWith('await generateObject({ model, experimental_telemetry: deps["telemetry"] });'),
      // No function's parameter at all.
      {
        path: "packages/agent/src/interpret-search-query.ts",
        content:
          'import { generateObject } from "ai";\nawait generateObject({ model, experimental_telemetry: deps.telemetry });\n',
      },
      // The option named in a comment only is not passed at all.
      seamWith(
        "/** experimental_telemetry passthrough */ await generateObject({ model, ...options });",
      ),
      // One whole pass does not cover a rebuilt one beside it.
      seamWith(
        "await generateObject({ model, experimental_telemetry: deps.telemetry }); await generateObject({ model, experimental_telemetry: { isEnabled: true } });",
      ),
    ];
    for (const seam of rebuilt) {
      expect(findTelemetryViolations([seam]), seam.content).toEqual([
        {
          file: "packages/agent/src/interpret-search-query.ts",
          kind: "rebuilt-seam-telemetry",
          functionName: "interpretSearchQuery",
        },
        {
          file: "packages/agent/src/interpret-search-query.ts",
          kind: "rebuilt-seam-telemetry",
          functionName: "interpretSearchQueryOutcome",
        },
      ]);
    }
    // The whole pass, in the two shapes a seam writes it, beside the field's
    // declaration in its type, and under another name for the dependencies.
    for (const seam of [
      seamWith("await generateObject({ model, experimental_telemetry: deps.telemetry });"),
      seamWith(
        "await generateObject({ model, ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }) });",
      ),
      seamWith(
        "/** experimental_telemetry passthrough */ await generateObject({ model, experimental_telemetry: injected.telemetry });",
        "injected: { telemetry?: { isEnabled: boolean } }",
      ),
    ]) {
      expect(findTelemetryViolations([seam]), seam.content).toEqual([]);
    }
  });

  it("holds only registered seam files to the whole-pass rule", () => {
    const direct: SourceFile = {
      path: "packages/jobs/src/direct.ts",
      content:
        'import { generateText } from "ai";\n' +
        'await generateText({ model, experimental_telemetry: telemetrySettings("direct") });\n',
    };
    expect(passesInjectedTelemetryWhole(direct.content)).toBe(false);
    expect(findTelemetryViolations([direct])).toEqual([]);
  });

  it("rejects an unwired detailed seam caller and accepts telemetrySettings wiring", () => {
    const unwired: SourceFile = {
      path: "apps/web/app/rogue-query.server.ts",
      content:
        'import { interpretSearchQueryOutcome } from "@matchwire/agent";\n' +
        "return await interpretSearchQueryOutcome(input, {});\n",
    };
    expect(findTelemetryViolations([unwired])).toEqual([
      {
        file: "apps/web/app/rogue-query.server.ts",
        kind: "unwired-seam-caller",
        functionName: "interpretSearchQueryOutcome",
      },
    ]);

    const wired: SourceFile = {
      path: "apps/web/app/rogue-query.server.ts",
      content:
        'import { interpretSearchQueryOutcome } from "@matchwire/agent";\n' +
        'import { telemetrySettings } from "@matchwire/observability";\n' +
        'return await interpretSearchQueryOutcome(input, { telemetry: telemetrySettings("interpret-search-query") });\n',
    };
    expect(findTelemetryViolations([wired])).toEqual([]);
  });

  it("keeps the backward-compatible nullable seam under the same caller guard", () => {
    const unwired: SourceFile = {
      path: "apps/web/app/legacy-query.server.ts",
      content:
        'import { interpretSearchQuery } from "@matchwire/agent";\n' +
        "return await interpretSearchQuery(input, {});\n",
    };
    expect(findTelemetryViolations([unwired])).toEqual([
      {
        file: "apps/web/app/legacy-query.server.ts",
        kind: "unwired-seam-caller",
        functionName: "interpretSearchQuery",
      },
    ]);
  });

  it("ignores lookalike identifiers that do not call a registered seam", () => {
    const source: SourceFile = {
      path: "packages/prompts/src/rogue.ts",
      content:
        "export function interpretSearchQueryPrompt(vars: Vars): string { return render(vars); }\n",
    };
    expect(findTelemetryViolations([source])).toEqual([]);
  });

  it("exempt scopes may call the AI SDK un-instrumented (evals, db scripts)", () => {
    const sources: SourceFile[] = [
      {
        path: "packages/evals/src/rogue-eval.ts",
        content: 'import { generateObject } from "ai";\nawait generateObject({ model, prompt });\n',
      },
      {
        path: "packages/db/src/scripts/rogue-cli.ts",
        content: 'import { generateObject } from "ai";\nawait generateObject({ model, prompt });\n',
      },
      {
        path: "packages/evals/src/rogue-agent.eval.ts",
        content:
          'import { judgeJobFit } from "@matchwire/agent";\nconst seated = await judgeJobFit(input, {});\n',
      },
    ];
    expect(findTelemetryViolations(sources)).toEqual([]);
  });

  it("a per-file exemption skips all checks for exactly that file", () => {
    const source: SourceFile = {
      path: "packages/jobs/src/special.ts",
      content: 'import { generateText } from "ai";\nawait generateText({ model, prompt });\n',
    };
    const exemptions = [{ file: "packages/jobs/src/special.ts", rationale: "test" }];
    expect(
      findTelemetryViolations(
        [source],
        TELEMETRY_PASSTHROUGH_SEAMS,
        TELEMETRY_EXEMPT_SCOPES,
        exemptions,
      ),
    ).toEqual([]);
    expect(findTelemetryViolations([source])).toHaveLength(1);
  });

  it("out-of-scope paths (tests, e2e, a compiled file) never reach the detector", () => {
    const sources: SourceFile[] = [
      {
        path: "packages/agent/src/interpret-search-query.test.ts",
        content: 'import { generateObject } from "ai";\nawait generateObject({ model, prompt });\n',
      },
      {
        path: "apps/web-e2e/src/rogue.ts",
        content: 'import { generateText } from "ai";\nawait generateText({ model, prompt });\n',
      },
      {
        path: "packages/jobs/dist/rogue.js" as string,
        content: 'import { generateText } from "ai";\n',
      },
    ];
    expect(sources.filter((source) => isSweepTarget(source.path))).toEqual([]);
    expect(findTelemetryViolations(sources)).toEqual([]);
  });
});

describe("the registered seams of the real source tree", () => {
  it("each pass the injected telemetry whole — every seam file of the registry, which is not empty", () => {
    const seamFiles = [...new Set(TELEMETRY_PASSTHROUGH_SEAMS.map((seam) => seam.file))];
    // The files registered when this rule was written are the floor, less one whose seam was retired.
    expect(seamFiles.length).toBeGreaterThanOrEqual(12);
    for (const file of seamFiles) {
      const source = REAL_SOURCES.find(({ path }) => path === file);
      expect(
        source && passesInjectedTelemetryWhole(source.content),
        `${file}: a seam sets experimental_telemetry to <parameter>.telemetry and names the field ` +
          "nowhere else but in its type and in a comparison with undefined",
      ).toBe(true);
    }
  });
});

describe("findStaleExemptions", () => {
  const realPaths = [
    "packages/evals/src/eval-live.ts",
    "packages/db/src/scripts/seed-org.ts",
    "packages/agent/src/interpret-search-query.ts",
    "packages/agent/src/interpret-candidate-query.ts",
    "packages/agent/src/draft-interest-note.ts",
    "packages/agent/src/draft-profile-summary.ts",
    "packages/agent/src/draft-conversation-reply.ts",
    "packages/agent/src/detect-asked-profile-facts.ts",
    "packages/agent/src/classify-private-condition.ts",
    "packages/agent/src/read-availability-note.ts",
    "packages/agent/src/classify-job-condition.ts",
    "packages/agent/src/derive-job-criteria.ts",
    "packages/agent/src/judge-job-fit.ts",
    "packages/agent/src/propose-brief-revision.ts",
    "packages/agent/src/normalize-occupations.ts",
    "packages/agent/src/run-structured-output-smoke.ts",
  ];

  it("a per-file exemption matching no existing file is reported", () => {
    const exemptions = [{ file: "packages/jobs/src/deleted.ts", rationale: "stale" }];
    expect(
      findStaleExemptions(
        realPaths,
        TELEMETRY_PASSTHROUGH_SEAMS,
        TELEMETRY_EXEMPT_SCOPES,
        exemptions,
      ),
    ).toEqual(["file exemption: packages/jobs/src/deleted.ts"]);
  });

  it("an exempt scope prefix containing no files is reported", () => {
    expect(
      findStaleExemptions(
        realPaths,
        TELEMETRY_PASSTHROUGH_SEAMS,
        [...TELEMETRY_EXEMPT_SCOPES, { prefix: "packages/gone/", rationale: "stale" }],
        TELEMETRY_FILE_EXEMPTIONS,
      ),
    ).toEqual(["scope exemption: packages/gone/"]);
  });

  it("a seam-registry entry whose file is gone is reported", () => {
    const seams = [
      ...TELEMETRY_PASSTHROUGH_SEAMS,
      { file: "packages/agent/src/renamed.ts", functionName: "renamedSeam", rationale: "stale" },
    ];
    expect(
      findStaleExemptions(realPaths, seams, TELEMETRY_EXEMPT_SCOPES, TELEMETRY_FILE_EXEMPTIONS),
    ).toEqual(["seam: packages/agent/src/renamed.ts"]);
  });
});

describe("findAiSdkCallImports (the import detector)", () => {
  it("finds named value imports, including as-aliases, across newlines", () => {
    expect(
      findAiSdkCallImports(
        'import { generateText as gen, streamText } from "ai";\nimport {\n  generateObject,\n} from "ai";\n',
      ),
    ).toEqual(["generateObject", "generateText", "streamText"]);
  });

  it("ignores type-only imports and non-call-function specifiers", () => {
    expect(findAiSdkCallImports('import type { TelemetrySettings } from "ai";\n')).toEqual([]);
    expect(
      findAiSdkCallImports('import { tool, type LanguageModel, stepCountIs } from "ai";\n'),
    ).toEqual([]);
    expect(findAiSdkCallImports('import { generateText, type ToolSet } from "ai";\n')).toEqual([
      "generateText",
    ]);
  });

  it("ignores imports from other modules", () => {
    expect(findAiSdkCallImports('import { generateText } from "./local-helper";\n')).toEqual([]);
  });
});
