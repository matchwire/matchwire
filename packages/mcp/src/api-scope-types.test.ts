import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The TYPE half of adding an API scope. A module that adds a scope at boot
 * declares it by merging into `ApiScopeExtensions`, and from then on its own
 * program may require that scope (`hasApiScope`) and declare a tool in its
 * category (`defineTool`); a program that declares nothing has the core
 * scopes and the core categories only.
 *
 * A merge widens the type for the whole program it is written in, so it
 * cannot be written in a file of this package — it would widen this
 * package's own types. Each case below is therefore a program of its own:
 * one file that exists only in memory, placed beside ./tool.ts so its imports
 * resolve as a real file's would, checked with this package's compiler
 * options.
 */

const SRC = dirname(fileURLToPath(import.meta.url));
const PROBE = join(SRC, "api-scope-types.probe.ts");

const MERGE = `
declare module "@matchwire/schema" {
  interface ApiScopeExtensions {
    "test_added:read": true;
  }
}
`;

const tool = (name: string, category: string) => `defineTool({
  kind: "read",
  name: "${name}",
  scope: "${category}",
  realm: "both",
  subject: NO_SUBJECT,
  title: "A probe tool",
  description: "A tool that exists only in this probe.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {},
  outputSchema: {},
  async handler() {
    return {};
  },
});`;

const CALLS = `
import { type ApiScope, type ApiScopeCategory, hasApiScope } from "@matchwire/schema";
import { defineTool, NO_SUBJECT } from "./tool";

declare const scopes: readonly string[];

export const core = hasApiScope(scopes, "search:read");
export const added = hasApiScope(scopes, "test_added:read");
export const coreScope: ApiScope = "posting:write";
export const addedScope: ApiScope = "test_added:read";
export const neverAdded: ApiScope = "test_added:write";
export const coreCategory: ApiScopeCategory = "posting";
export const addedCategory: ApiScopeCategory = "test_added";
export const coreTool = ${tool("probe_core", "search")}
export const addedTool = ${tool("probe_added", "test_added")}
`;

function compilerOptions(): ts.CompilerOptions {
  const configPath = join(SRC, "..", "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
  return { ...parsed.options, noEmit: true, declaration: false, declarationMap: false };
}

/** The lines of the in-memory probe file that carry an error, 1-based and in order. */
function probeErrorLines(text: string): number[] {
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => file === PROBE || fileExists.call(host, file);
  host.readFile = (file) => (file === PROBE ? text : readFile.call(host, file));
  host.getSourceFile = (file, languageVersion, ...rest) =>
    file === PROBE
      ? ts.createSourceFile(file, text, languageVersion, true)
      : getSourceFile.call(host, file, languageVersion, ...rest);
  const program = ts.createProgram({ rootNames: [PROBE], options, host });
  const probe = program.getSourceFile(PROBE);
  if (probe === undefined) throw new Error("the probe file is not in the program");
  return [...program.getSyntacticDiagnostics(probe), ...program.getSemanticDiagnostics(probe)].map(
    (diagnostic) =>
      diagnostic.start === undefined
        ? 0
        : probe.getLineAndCharacterOfPosition(diagnostic.start).line + 1,
  );
}

/** The 1-based line of the probe on which `needle` first appears. */
function lineOf(text: string, needle: string): number {
  const index = text.split("\n").findIndex((line) => line.includes(needle));
  if (index < 0) throw new Error(`the probe has no line with ${needle}`);
  return index + 1;
}

describe("the API scope types, with and without a module's merge", { timeout: 120_000 }, () => {
  it("a core program requires a core scope and declares a core category, and is refused the added ones", () => {
    // Every line that names the added scope or its category, and no core line.
    expect(probeErrorLines(CALLS)).toEqual([
      lineOf(CALLS, "export const added = hasApiScope"),
      lineOf(CALLS, "export const addedScope"),
      lineOf(CALLS, "export const neverAdded"),
      lineOf(CALLS, "export const addedCategory"),
      lineOf(CALLS, 'scope: "test_added",'),
    ]);
  });

  it("a program that merges the scope in requires it and declares a tool in its category; a scope it did not merge stays refused", () => {
    const merged = `${CALLS}${MERGE}`;
    expect(probeErrorLines(merged)).toEqual([lineOf(merged, "export const neverAdded")]);
  });
});
