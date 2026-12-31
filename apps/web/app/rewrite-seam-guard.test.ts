import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The approved LLM entry points enforce telemetry, rate limits, input restrictions and
// daily spend accounting. This scan checks call sites. Each entry point has its own
// tests for those controls.

const appDir = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(appDir, "..", "..", "..", "packages", "mcp", "src");

// Search interpretation is a separate sanctioned seam with the same
// telemetry, rate-limit, and injected-dependency discipline.
const ALLOWED = new Set([
  "rewrite.server.ts",
  "interpret-query.server.ts",
  "brief-guide.server.ts",
  "private-conditions.server.ts",
  "job-conditions.server.ts",
  "applications.server.ts",
]);

/** import/export-from specifiers hitting the LLM packages. */
const LLM_IMPORT =
  /(?:from|import|require\()\s*\(?["'](?:ai|@ai-sdk\/[^"']*|@matchwire\/agent)["']/;

/**
 * A test file by its NAME, spelled as the glob `**\/*.test.*` reads a file:
 * the name carries `.test.` — `.integration.test.ts` and `.release.test.tsx`
 * alike. `apps/web/turbo.json` leaves the files so named under
 * `packages/mcp/src` out of this task's hash, so no walk of that tree may
 * open one: a file read and not hashed is a result turbo replays after the
 * file changed (docs/decisions/0062).
 */
const isTestFileName = (name: string) => /\.test\./.test(name);
const isUnderMcp = (dir: string) => dir === mcpDir || dir.startsWith(mcpDir + sep);

/**
 * Every `.ts`/`.tsx` under `dir` — but for the test files of the MCP tree,
 * which the walker itself leaves out wherever it is called from, so a second
 * walk of that tree cannot open what the first one does not.
 */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !(isUnderMcp(dir) && isTestFileName(entry.name))) {
      out.push(path);
    }
  }
  return out;
}

// Read during collection so filesystem latency stays outside each test's timeout.
const readTree = (dir: string) =>
  new Map(sourceFiles(dir).map((file) => [file, readFileSync(file, "utf8")] as const));
// The app's own tree is read whole — the first test below holds its test
// files too. The MCP tree is read without its test files: every reading of it
// below is about production modules, and the task does not hash them.
const APP_TEXT = readTree(appDir);
const MCP_TEXT = readTree(mcpDir);

describe("LLM seam guard", () => {
  it("no module in apps/web/app imports ai / @ai-sdk/* / @matchwire/agent except rewrite.server.ts", () => {
    const offenders: string[] = [];
    for (const [file, source] of APP_TEXT) {
      const name = relative(appDir, file);
      if (ALLOWED.has(name)) continue;
      if (LLM_IMPORT.test(source)) offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });

  it("every `_action=rewrite-field` arm runs behind a realm gate through handleRewriteField — the consuming route set is closed (ADR-0098; including /decisions and the evaluation page)", () => {
    const consumers: string[] = [];
    for (const [file, source] of APP_TEXT) {
      if (!file.startsWith(join(appDir, "routes") + sep)) continue;
      if (!/rewrite-field/.test(source) || /\.test\.tsx?$/.test(file)) continue;
      consumers.push(relative(appDir, file));
      expect(source, file).toMatch(/handleRewriteField\(/);
    }
    expect(consumers.sort()).toEqual([
      "routes/company.tsx",
      "routes/conversation.tsx",
      "routes/decisions.tsx",
      "routes/evaluation-request-detail.tsx",
      "routes/job-brief.tsx",
      "routes/job-tell.tsx",
      "routes/profile.tsx",
      "routes/search-job.tsx",
    ]);
  });

  it("the allowed seam really does import the model (the guard is not vacuous)", () => {
    const source = readFileSync(join(appDir, "rewrite.server.ts"), "utf8");
    expect(LLM_IMPORT.test(source)).toBe(true);
  });
});

const MODEL_CALLEES = new Set([
  "generate",
  "generateText",
  "generateObject",
  "draftInterestNote",
  "draftConversationReplyText",
  "interpretSearchQueryOutcome",
  "interpretSearchQuery",
  "classifyPrivateConditionOutcome",
  "classifyPrivateCondition",
  "classifyJobConditionOutcome",
  "classifyJobCondition",
  "readAvailabilityNoteOutcome",
  "readAvailabilityNote",
]);
const SPEND_CALLEES = new Set(["spend", "spendLlmAttempt"]);

const MCP_PREFIX = "../../../packages/mcp/src/";

/**
 * Per file: the value imports it takes from the LLM packages, the model
 * callees it may spell, and how many times it binds the ledger's DEFAULT
 * (`llmSpendSeam(getDb())`) — one per entrance that takes `deps.spend`, so a
 * default quietly replaced by a pass-through goes red here even where no
 * integration test reads the real ledger. The MCP tools bind `ctx.db`
 * through `spendLlmAttempt` directly and carry no default.
 */
const SPEND_WRAPPED: Record<string, { imports: string[]; callees: string[]; defaults: number }> = {
  "rewrite.server.ts": {
    imports: [
      "buildDraftConversationReplyInput",
      "buildDraftInterestNoteInput",
      "draftConversationReplyText",
      "draftInterestNote",
      "generateText",
      "modelFor",
      "summarizeProfileForDraft",
    ],
    callees: ["draftConversationReplyText", "draftInterestNote", "generate"],
    defaults: 3,
  },
  "interpret-query.server.ts": {
    imports: ["OCCUPATION_TERM_RESOLUTION_LIMIT", "interpretSearchQueryOutcome"],
    callees: ["interpretSearchQueryOutcome"],
    defaults: 1,
  },
  "brief-guide.server.ts": {
    imports: ["generateText", "modelFor"],
    callees: ["generate"],
    defaults: 1,
  },
  "private-conditions.server.ts": {
    imports: [
      "buildClassifyPrivateConditionInput",
      "classifyPrivateConditionOutcome",
      "isNonTransientLlmFailure",
    ],
    callees: ["classifyPrivateConditionOutcome"],
    defaults: 1,
  },
  "job-conditions.server.ts": {
    imports: [
      "buildClassifyJobConditionInput",
      "classifyJobConditionOutcome",
      "isNonTransientLlmFailure",
    ],
    callees: ["classifyJobConditionOutcome"],
    defaults: 1,
  },
  "applications.server.ts": {
    imports: [
      "buildReadAvailabilityNoteInput",
      "isNonTransientLlmFailure",
      "readAvailabilityNoteOutcome",
    ],
    callees: ["readAvailabilityNoteOutcome"],
    defaults: 1,
  },
  [`${MCP_PREFIX}private-conditions-tools.ts`]: {
    imports: ["buildClassifyPrivateConditionInput", "classifyPrivateConditionOutcome"],
    callees: ["classifyPrivateConditionOutcome"],
    defaults: 0,
  },
  [`${MCP_PREFIX}candidate-slot-tools.ts`]: {
    imports: ["buildReadAvailabilityNoteInput", "readAvailabilityNoteOutcome"],
    callees: ["readAvailabilityNoteOutcome"],
    defaults: 0,
  },
  [`${MCP_PREFIX}job-conditions-tools.ts`]: {
    imports: ["buildClassifyJobConditionInput", "classifyJobConditionOutcome"],
    callees: ["classifyJobConditionOutcome"],
    defaults: 0,
  },
};

/**
 * The callee's bare name: `generate(`, `d.generate(` and `d["generate"](`
 * alike — a member call reaches the same model as a local one.
 */
function calleeName(call: ts.CallExpression): string | null {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)) {
    return callee.argumentExpression.text;
  }
  return null;
}

const LLM_PACKAGE = /^(?:ai|@ai-sdk\/.+|@matchwire\/agent)$/;
const AI_PACKAGE = /^(?:ai|@ai-sdk\/.+)$/;

function isDefaultLedgerBinding(spelled: string | null, first: ts.Expression | undefined) {
  return (
    spelled === "llmSpendSeam" &&
    first !== undefined &&
    ts.isCallExpression(first) &&
    calleeName(first) === "getDb"
  );
}

function isModelCall(name: string, aiValues: Set<string>) {
  return MODEL_CALLEES.has(name) || aiValues.has(name);
}

/**
 * Everything the parser reads off one seam file. `imports` lists every way
 * the file reaches an LLM package — a value import by the MODULE's name (an
 * `as` alias cannot hide it), a re-export (`export … from`), a namespace
 * import (`*`) and a dynamic `import()` (`import(<package>)`). `calls` names
 * each model call by the module's name too: an aliased local is resolved
 * back, and every value the file takes from `ai` / `@ai-sdk/*` counts as a
 * model call whether or not it is in MODEL_CALLEES.
 */
function readSeam(source: string): {
  imports: string[];
  calls: { name: string; wrapped: boolean }[];
  defaults: number;
} {
  const tree = ts.createSourceFile("seam.ts", source, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const calls: { name: string; wrapped: boolean }[] = [];
  const aliases = new Map<string, string>();
  const aiValues = new Set<string>();
  let defaults = 0;
  for (const statement of tree.statements) {
    const isLlmValueImport =
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      LLM_PACKAGE.test(statement.moduleSpecifier.text) &&
      statement.importClause !== undefined &&
      !statement.importClause.isTypeOnly;
    if (isLlmValueImport) {
      const fromAi = AI_PACKAGE.test(statement.moduleSpecifier.text);
      const bindings = statement.importClause.namedBindings;
      if (statement.importClause.name !== undefined) {
        imports.push("default");
        aliases.set(statement.importClause.name.text, "default");
        if (fromAi) aiValues.add("default");
      }
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const name = (element.propertyName ?? element.name).text;
          imports.push(name);
          aliases.set(element.name.text, name);
          if (fromAi) aiValues.add(name);
        }
      }
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) imports.push("*");
    }
    const isLlmValueReexport =
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      LLM_PACKAGE.test(statement.moduleSpecifier.text) &&
      !statement.isTypeOnly;
    if (isLlmValueReexport) {
      const clause = statement.exportClause;
      if (clause === undefined || ts.isNamespaceExport(clause)) imports.push("export *");
      else {
        for (const element of clause.elements) {
          if (!element.isTypeOnly) {
            imports.push(`export ${(element.propertyName ?? element.name).text}`);
          }
        }
      }
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const isLlmDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        first !== undefined &&
        ts.isStringLiteral(first) &&
        LLM_PACKAGE.test(first.text);
      if (isLlmDynamicImport) {
        imports.push(`import(${first.text})`);
      }
      const spelled = calleeName(node);
      const name = spelled === null ? null : (aliases.get(spelled) ?? spelled);
      if (name !== null && isModelCall(name, aiValues)) {
        let wrapped = false;
        for (let up = node.parent; up !== undefined; up = up.parent) {
          if (ts.isCallExpression(up) && SPEND_CALLEES.has(calleeName(up) ?? "")) {
            wrapped = true;
            break;
          }
        }
        calls.push({ name, wrapped });
      }
      if (isDefaultLedgerBinding(spelled, first)) {
        defaults += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { imports: imports.sort(), calls, defaults };
}

describe("LLM spend ledger guard", () => {
  for (const [name, expected] of Object.entries(SPEND_WRAPPED)) {
    it(`${name}: imports exactly ${expected.imports.length} names from the LLM packages, every model call runs inside the ledger's seam, and the default ledger is bound ${expected.defaults} time(s)`, () => {
      const seam = readSeam(readFileSync(join(appDir, name), "utf8"));
      expect(seam.imports).toEqual([...expected.imports].sort());
      expect([...new Set(seam.calls.map((call) => call.name))].sort()).toEqual(expected.callees);
      expect(seam.calls.filter((call) => !call.wrapped).map((call) => call.name)).toEqual([]);
      expect(seam.defaults).toBe(expected.defaults);
    });
  }

  it("the wrapped web set IS the sanctioned set — a seam nobody wraps cannot join ALLOWED quietly", () => {
    const wrappedWeb = Object.keys(SPEND_WRAPPED).filter((name) => !name.startsWith(MCP_PREFIX));
    expect(wrappedWeb.sort()).toEqual([...ALLOWED].sort());
  });

  it("the wrapped MCP set IS every production module under packages/mcp/src that imports the LLM packages", () => {
    const importers = [...MCP_TEXT]
      .filter(([file]) => !/\.test\.tsx?$/.test(file))
      .filter(([, source]) => LLM_IMPORT.test(source))
      .map(([file]) => relative(mcpDir, file));
    const wrappedMcp = Object.keys(SPEND_WRAPPED)
      .filter((name) => name.startsWith(MCP_PREFIX))
      .map((name) => name.slice(MCP_PREFIX.length));
    expect(importers.sort()).toEqual(wrappedMcp.sort());
  });

  it("the reader sees what it pins: in a copy of a seam, an unwrapped local call, a member call, a bare and an aliased seam call, an unlisted `ai` value, a re-export, a dynamic import and a pass-through default all show up", () => {
    const source = readFileSync(join(appDir, "brief-guide.server.ts"), "utf8");
    const pinned = SPEND_WRAPPED["brief-guide.server.ts"];
    if (pinned === undefined) throw new Error("brief-guide.server.ts is pinned above");
    // The specifiers are assembled so the import sweep above does not read
    // this test as a seam.
    const agent = ["@matchwire", "agent"].join("/");
    const ai = ["a", "i"].join("");
    const planted = `${source}
import { interpretSearchQuery, classifyPrivateCondition as probeSeam } from "${agent}";
import { streamText } from "${ai}";
export { judgeJobFit } from "${agent}";
export const probe = () => generate({} as never);
export const probeMember = (d: BriefGuideDeps) => d.generate?.({} as never);
export const probeSeamCall = () => interpretSearchQuery({} as never, {} as never);
export const probeAlias = () => probeSeam({} as never);
export const probeAi = () => streamText({} as never);
export const probeDynamic = async () => (await import("${agent}")).deriveJobCriteria({} as never);
`;
    const seam = readSeam(planted);
    expect(seam.imports).toEqual(
      [
        ...pinned.imports,
        "classifyPrivateCondition",
        "interpretSearchQuery",
        "streamText",
        "export judgeJobFit",
        `import(${agent})`,
      ].sort(),
    );
    expect(seam.calls.filter((call) => !call.wrapped).map((call) => call.name)).toEqual([
      "generate",
      "generate",
      "interpretSearchQuery",
      "classifyPrivateCondition",
      "streamText",
    ]);
    // The default's spelling in a comment is not a binding; a pass-through in
    // its place is none.
    expect(readSeam(`${source} /* llmSpendSeam(getDb()) */`).defaults).toBe(pinned.defaults);
    expect(
      readSeam(source.replace("llmSpendSeam(getDb())", "(async (_lane, run) => run())")).defaults,
    ).toBe(pinned.defaults - 1);
  });
});

/**
 * The ledger observes and never stops (ADR-0199): whatever today's total, no
 * screen and no MCP tool reads it — the buttons, the copy and the refusals
 * stay what they are. The day-total readers are named only by the ledger
 * module, its barrel and the operator scripts under `packages/jobs`.
 */
describe("the ledger's totals reach no screen and no tool", () => {
  const readers = ["llmSpendForDay", "llmSpendByLaneForDay"];
  const production = (tree: Map<string, string>) =>
    [...tree].filter(([file]) => !/\.test\.tsx?$/.test(file));

  it("the walk reads both trees (a sweep over nothing proves nothing)", () => {
    expect(production(APP_TEXT).length).toBeGreaterThan(200);
    expect(production(MCP_TEXT).length).toBeGreaterThan(30);
  });

  it("the walk of packages/mcp/src opens no test file — the names this task's inputs leave out of the hash (apps/web/turbo.json) — and the app's own walk still opens its test files", () => {
    const named = (tree: Map<string, string>) =>
      [...tree.keys()].filter((file) => isTestFileName(basename(file)));
    expect(named(MCP_TEXT).map((file) => relative(mcpDir, file))).toEqual([]);
    expect(named(APP_TEXT).length).toBeGreaterThan(100);
    // …and the name reader FIRES on each lane's spelling, and on nothing else.
    expect(
      [
        "a.test.ts",
        "a.integration.test.tsx",
        "a.release.test.ts",
        "a.test.mjs",
        "a.test.d.ts",
        "a.ts",
        "test.ts",
        "a-test.ts",
        "testing.ts",
      ].filter(isTestFileName),
    ).toEqual([
      "a.test.ts",
      "a.integration.test.tsx",
      "a.release.test.ts",
      "a.test.mjs",
      "a.test.d.ts",
    ]);
  });

  for (const [label, dir, tree] of [
    ["apps/web/app", appDir, APP_TEXT],
    ["packages/mcp/src", mcpDir, MCP_TEXT],
  ] as const) {
    it(`no production module under ${label} names a day-total reader`, () => {
      const offenders = production(tree)
        .filter(([, source]) => readers.some((reader) => source.includes(reader)))
        .map(([file]) => relative(dir, file));
      expect(offenders).toEqual([]);
    });
  }
});
