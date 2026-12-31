import ts from "typescript";

/**
 * DB-free telemetry-wiring coverage check using the coverage-gate
 * pattern (`choke-write-coverage.ts` ADR-0101, `rls-coverage.ts` ADR-0070)
 * applied to LLM observability: span emission is per-call-site opt-in
 * (ADR-0020), so an AI SDK call that omits `experimental_telemetry` is
 * silently invisible in Langfuse, and a hand-rolled
 * `experimental_telemetry: { isEnabled: true }` literal bypasses the
 * record-off PII default that `telemetrySettings()` enforces. The
 * colocated unit test sweeps the whole apps+packages source tree; it runs
 * under `pnpm test` — the PR gate — with no database or network, so a new
 * unwired or hand-wired LLM call site is unmergeable.
 *
 * A registered passthrough seam carries a second duty, read off its syntax
 * tree: it hands the injected object to the AI SDK whole. `telemetrySettings()`
 * puts this package's tracer on the object, and a seam that rebuilt it field
 * by field would drop the tracer — the call's spans would then start on
 * whatever provider is registered in the OpenTelemetry API, or nowhere.
 *
 * Known limits (deliberate, the choke-write posture): the regex detector does
 * not follow namespace imports (`import * as ai from "ai"`), dynamic
 * `import("ai")`, re-exported aliases, or per-call granularity (a file with two AI SDK calls where only
 * one is wired passes) — those stay on review discipline. The sweep is
 * defense in depth over the ONE structural fact it can check cheaply: every
 * production file that imports an AI SDK call function must build its
 * telemetry via `telemetrySettings()` or be a registered passthrough seam.
 * The whole-pass rule reads names in one seam file's syntax, not values: it
 * does not follow the injected object through a call (a helper that rebuilds
 * or mutates it without naming the field) or through a destructuring
 * assignment that writes the parameter or the option, and it does not look at
 * a caller, which could build the object it injects out of
 * `telemetrySettings()`'s fields.
 */

/** The AI SDK call functions whose spans carry LLM telemetry (ADR-0020). */
const AI_SDK_CALL_FUNCTIONS = [
  "generateText",
  "generateObject",
  "streamText",
  "streamObject",
] as const;

export interface TelemetryPassthroughSeam {
  /** Repo-root-relative POSIX path of the module defining the seam. */
  file: string;
  /** The exported function whose callers must supply the telemetry config. */
  functionName: string;
  /** Why this file passes telemetry through instead of building it. */
  rationale: string;
}

/**
 * The passthrough-seam registry for DB-free `@matchwire/agent`
 * modules that accept `experimental_telemetry` via dependency injection so
 * evals can call them without telemetry. The seam file itself is allowed to
 * spread `deps.telemetry` without calling `telemetrySettings()`; in exchange,
 * every production CALLER of a registered function must contain
 * `telemetrySettings(` — forgetting `deps.telemetry` at the caller is the
 * wiring leak this closes — and the seam file must pass the injected object on
 * whole (see {@link findSeamTelemetryRebuilds}). A new DI seam must be argued
 * in review and added here — otherwise the sweep fails the PR.
 */
export const TELEMETRY_PASSTHROUGH_SEAMS: readonly TelemetryPassthroughSeam[] = [
  {
    file: "packages/agent/src/interpret-search-query.ts",
    functionName: "interpretSearchQueryOutcome",
    rationale:
      "DB-free detailed extract seam; the web tier injects telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/interpret-search-query.ts",
    functionName: "interpretSearchQuery",
    rationale:
      "Backward-compatible nullable wrapper over the DB-free extract seam; production callers must " +
      "still inject telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/draft-interest-note.ts",
    functionName: "draftInterestNote",
    rationale:
      "DB-free draft seam (the match card's note under the person's instruction, ADR-0235 §4). " +
      "The round preparation job and the web action that creates a draft inject telemetrySettings via deps.telemetry.",
  },
  {
    file: "packages/agent/src/draft-profile-summary.ts",
    functionName: "draftProfileSummary",
    rationale:
      "This function uses no database. The import worker injects telemetrySettings via " +
      "deps.telemetry",
  },
  {
    file: "packages/agent/src/draft-conversation-reply.ts",
    functionName: "draftConversationReplyText",
    rationale:
      "Reply drafts need no database access. Every caller injects telemetrySettings " +
      "via deps.telemetry",
  },
  {
    file: "packages/agent/src/detect-asked-profile-facts.ts",
    functionName: "detectAskedProfileFacts",
    rationale:
      "DB-free asked-fact detection seam for a chat's unreplied company messages; every caller " +
      "injects telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/classify-private-condition.ts",
    functionName: "classifyPrivateConditionOutcome",
    rationale:
      "The classifier uses no database. The web action and MCP tool inject " +
      "telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/classify-private-condition.ts",
    functionName: "classifyPrivateCondition",
    rationale:
      "Nullable wrapper over the DB-free compile seam (the DB choke's ClassifyConditionSeam contract); " +
      "production callers must still inject telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/read-availability-note.ts",
    functionName: "readAvailabilityNoteOutcome",
    rationale:
      "Reading the candidate's availability requires no database. Both callers " +
      "(web decline, MCP respond) inject telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/read-availability-note.ts",
    functionName: "readAvailabilityNote",
    rationale:
      "Nullable wrapper over the reading seam (the DB choke's AvailabilityNoteSeam contract); " +
      "production callers must still inject telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/classify-job-condition.ts",
    functionName: "classifyJobConditionOutcome",
    rationale:
      "The job condition classifier uses no database. When saving a job, " +
      "callers inject telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/classify-job-condition.ts",
    functionName: "classifyJobCondition",
    rationale:
      "Nullable wrapper over the employer-side compile seam (the DB choke's ClassifyJobConditionSeam " +
      "contract); production callers must still inject telemetrySettings via deps.telemetry",
  },
  {
    file: "packages/agent/src/derive-job-criteria.ts",
    functionName: "deriveJobCriteria",
    rationale:
      "This function uses no database. The job-fit-scan worker injects telemetrySettings via " +
      "deps.telemetry",
  },
  {
    file: "packages/agent/src/judge-job-fit.ts",
    functionName: "judgeJobFit",
    rationale:
      "This function uses no database. The job-fit-scan worker injects telemetrySettings via " +
      "deps.telemetry",
  },
  {
    file: "packages/agent/src/propose-brief-revision.ts",
    functionName: "proposeBriefRevision",
    rationale:
      "This function uses no database. The brief-revision-scan worker injects telemetrySettings " +
      "via deps.telemetry",
  },
  {
    file: "packages/agent/src/normalize-occupations.ts",
    functionName: "normalizeOccupations",
    rationale:
      "This function uses no database. The occupation:normalize worker injects " +
      "telemetrySettings via deps.telemetry",
  },
];

export interface TelemetryExemptScope {
  /** Repo-root-relative POSIX path prefix. */
  prefix: string;
  /** Why everything under the prefix may call the AI SDK un-instrumented. */
  rationale: string;
}

/**
 * Directory-scope exemptions are explicit and rationale-carrying,
 * never a convenience allowlist. A prefix matching no existing file fails the
 * sweep (see {@link findStaleExemptions}), so a moved directory cannot leave
 * a silent hole.
 */
export const TELEMETRY_EXEMPT_SCOPES: readonly TelemetryExemptScope[] = [
  {
    prefix: "packages/evals/",
    rationale:
      "eval harness — runs against golden datasets with its own reporting; " +
      "no runtime telemetry by design (ADR-0019)",
  },
  {
    prefix: "packages/db/src/scripts/",
    rationale:
      "one-off maintenance CLIs run by the maintainer, not runtime traffic; " +
      "the LLM monitors (M1-M3) watch prod only",
  },
];

export interface TelemetryFileExemption {
  /** Repo-root-relative POSIX path of the exempt file. */
  file: string;
  /** Why this single file may bypass the wiring rule. */
  rationale: string;
}

/**
 * Per-file exemptions. Any exception is argued in review and lands here with
 * its rationale; an entry matching no existing file fails the sweep.
 */
export const TELEMETRY_FILE_EXEMPTIONS: readonly TelemetryFileExemption[] = [
  {
    file: "packages/agent/src/run-structured-output-smoke.ts",
    rationale:
      "CI-only contract probe: one deliberately truncated request per structured-output seam, asking " +
      "whether the provider ACCEPTS the schema. Its answers are unusable by construction, so tracing " +
      "them would pollute the Langfuse quality timeline the monitors read",
  },
];

/**
 * Sweep scope: application/package source only — tests, the db and rag test
 * harnesses and the e2e app are out of scope, and build output never arrives:
 * the walk that lists the paths does not descend into it. Unlike the
 * choke-write sweep, `packages/db/src/scripts/` stays IN scope here and is
 * carved out via {@link TELEMETRY_EXEMPT_SCOPES} instead, so the exemption
 * carries a rationale and rots loudly. Paths are repo-root-relative POSIX.
 */
export function isSweepTarget(path: string): boolean {
  if (!/^(?:apps\/[^/]+\/(?:app|src)|packages\/[^/]+\/src)\/.+\.tsx?$/.test(path)) {
    return false;
  }
  if (/\.test\.tsx?$/.test(path)) return false; // *.test.ts(x), *.integration.test.ts
  if (path.startsWith("apps/web-e2e/")) return false;
  if (path.startsWith("packages/db/src/testing/")) return false;
  if (path.startsWith("packages/rag/src/testing/")) return false;
  return true;
}

/** True when the path is covered by a scope or per-file exemption. */
function isExempt(
  path: string,
  scopes: readonly TelemetryExemptScope[] = TELEMETRY_EXEMPT_SCOPES,
  files: readonly TelemetryFileExemption[] = TELEMETRY_FILE_EXEMPTIONS,
): boolean {
  return (
    scopes.some((scope) => path.startsWith(scope.prefix)) ||
    files.some((exemption) => exemption.file === path)
  );
}

export interface SourceFile {
  /** Repo-root-relative POSIX path. */
  path: string;
  content: string;
}

/**
 * Named imports of AI SDK call functions from `"ai"` in `content`. Handles
 * multi-line import statements and
 * `as`-aliases; ignores `import type { ... }` statements and `type`-prefixed
 * specifiers — a type-only import makes no call.
 */
export function findAiSdkCallImports(content: string): string[] {
  const found = new Set<string>();
  for (const match of content.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']ai["']/g)) {
    if (match[1] !== undefined) continue; // import type { ... } — no runtime call
    for (const rawSpecifier of (match[2] ?? "").split(",")) {
      const specifier = rawSpecifier.trim();
      if (specifier === "" || specifier.startsWith("type ")) continue;
      const name = specifier.split(/\s+/)[0] ?? "";
      if ((AI_SDK_CALL_FUNCTIONS as readonly string[]).includes(name)) found.add(name);
    }
  }
  return [...found].sort();
}

type TelemetryViolationKind =
  /** Imports an AI SDK call function but never sets `experimental_telemetry`. */
  | "missing-telemetry"
  /** Sets `experimental_telemetry` without `telemetrySettings()`, bypassing the record-off default. */
  | "hand-rolled-telemetry"
  /** Calls a registered passthrough seam without building `telemetrySettings()` in the caller file. */
  | "unwired-seam-caller"
  /** A registered seam file sets `experimental_telemetry` to anything but its injected `telemetry`, whole. */
  | "rebuilt-seam-telemetry";

export interface TelemetryViolation {
  file: string;
  kind: TelemetryViolationKind;
  /** The AI SDK or seam function that triggered the violation. */
  functionName: string;
}

/** The option an AI SDK call takes its telemetry settings under. */
const TELEMETRY_OPTION = "experimental_telemetry";
/** The field a seam's dependencies carry the injected settings in. */
const INJECTED_FIELD = "telemetry";

/**
 * Whether a seam file hands its injected telemetry to the AI SDK whole — and
 * does nothing else with it. True when all of this holds, read off the file's
 * syntax tree (comments are not code: a name in one counts for nothing):
 *
 * - every place the code names the option is a property set to
 *   `<parameter>.telemetry`, the parameter one of an enclosing function's own,
 *   and there is at least one such place;
 * - every other place the code names `telemetry` is the field's declaration in
 *   a type, or `<parameter>.telemetry` compared with `undefined`;
 * - no such parameter is the target of a plain assignment (`deps = …`,
 *   `deps ??= …`), and no variable takes its name.
 *
 * Anything else is a rebuild, or the room for one: an object literal, a
 * local, a shorthand or destructured property, a call, a plain write through
 * the field (`deps.telemetry = …`), an object the file built that happens to
 * carry a `telemetry` of its own.
 */
export function passesInjectedTelemetryWhole(content: string): boolean {
  const file = ts.createSourceFile("seam.ts", content, ts.ScriptTarget.Latest, true);
  const named = (node: ts.Node, text: string): node is ts.Identifier | ts.StringLiteralLike =>
    (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === text;
  const isOwnParameter = (name: ts.Identifier): boolean => {
    for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
      if (
        ts.isFunctionLike(scope) &&
        scope.parameters.some((parameter) => named(parameter.name, name.text))
      ) {
        return true;
      }
    }
    return false;
  };
  /** `<parameter>.telemetry`. */
  const isInjected = (node: ts.Node): node is ts.PropertyAccessExpression =>
    ts.isPropertyAccessExpression(node) &&
    node.name.text === INJECTED_FIELD &&
    ts.isIdentifier(node.expression) &&
    isOwnParameter(node.expression);
  const isUndefinedCheck = (node: ts.Node): boolean =>
    ts.isBinaryExpression(node) &&
    [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken].includes(
      node.operatorToken.kind,
    ) &&
    [node.left, node.right].some((side) => named(side, "undefined"));

  let whole = 0;
  let other = 0;
  const carriers = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (named(node, TELEMETRY_OPTION)) {
      const { parent } = node;
      const passed =
        ts.isPropertyAssignment(parent) && parent.name === node && isInjected(parent.initializer);
      if (passed) whole += 1;
      else other += 1;
    } else if (named(node, INJECTED_FIELD)) {
      const access = node.parent;
      const use = access.parent;
      if (ts.isPropertySignature(access) && access.name === node) {
        // The field's declaration in the dependencies' type.
      } else if (
        isInjected(access) &&
        access.name === node &&
        ((ts.isPropertyAssignment(use) && named(use.name, TELEMETRY_OPTION)) ||
          isUndefinedCheck(use))
      ) {
        carriers.add((access.expression as ts.Identifier).text);
      } else {
        other += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // A carrier that is written to, or whose name a variable takes, is no longer
  // known to be the object the caller injected.
  const isCarrier = (node: ts.Node): boolean => ts.isIdentifier(node) && carriers.has(node.text);
  const rebinds = (node: ts.Node): boolean =>
    ((ts.isVariableDeclaration(node) || ts.isBindingElement(node)) && isCarrier(node.name)) ||
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      isCarrier(node.left)) ||
    (ts.forEachChild(node, rebinds) ?? false);
  return whole > 0 && other === 0 && !rebinds(file);
}

/**
 * Sweep `sources` for the four wiring leaks. Exempt files (scope or
 * per-file) are skipped entirely; registered seam files may pass
 * `experimental_telemetry` through without `telemetrySettings(`, and must
 * pass it whole. Empty result = every production LLM call site is wired.
 */
export function findTelemetryViolations(
  sources: readonly SourceFile[],
  seams: readonly TelemetryPassthroughSeam[] = TELEMETRY_PASSTHROUGH_SEAMS,
  scopes: readonly TelemetryExemptScope[] = TELEMETRY_EXEMPT_SCOPES,
  fileExemptions: readonly TelemetryFileExemption[] = TELEMETRY_FILE_EXEMPTIONS,
): TelemetryViolation[] {
  const seamFiles = new Set(seams.map((seam) => seam.file));
  const seamCalls = seams.map((seam) => ({
    seam,
    // `\s*\(` keeps lookalikes out: `interpretSearchQueryPrompt(` does not match.
    pattern: new RegExp(`\\b${seam.functionName}\\s*\\(`),
  }));

  const violations: TelemetryViolation[] = [];
  for (const source of sources) {
    if (!isSweepTarget(source.path)) continue;
    if (isExempt(source.path, scopes, fileExemptions)) continue;
    const imported = findAiSdkCallImports(source.content);
    const hasTelemetryObject = source.content.includes("experimental_telemetry");
    const callsTelemetrySettings = source.content.includes("telemetrySettings(");

    if (imported.length > 0) {
      if (!hasTelemetryObject) {
        for (const functionName of imported) {
          violations.push({ file: source.path, kind: "missing-telemetry", functionName });
        }
      } else if (!callsTelemetrySettings && !seamFiles.has(source.path)) {
        for (const functionName of imported) {
          violations.push({ file: source.path, kind: "hand-rolled-telemetry", functionName });
        }
      }
    }

    if (seamFiles.has(source.path) && !passesInjectedTelemetryWhole(source.content)) {
      for (const seam of seams) {
        if (seam.file !== source.path) continue;
        violations.push({
          file: source.path,
          kind: "rebuilt-seam-telemetry",
          functionName: seam.functionName,
        });
      }
    }

    for (const { seam, pattern } of seamCalls) {
      if (source.path === seam.file) continue; // the seam's own declaration
      if (pattern.test(source.content) && !callsTelemetrySettings) {
        violations.push({
          file: source.path,
          kind: "unwired-seam-caller",
          functionName: seam.functionName,
        });
      }
    }
  }
  return violations.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.kind.localeCompare(b.kind) ||
      a.functionName.localeCompare(b.functionName),
  );
}

/**
 * Non-exempt sweep-target files importing an AI SDK call function — the
 * denominator for the scope guard: a path-resolution bug that
 * stopped the walk from seeing the real call sites would drop this below the
 * known floor and fail loudly instead of green-washing.
 */
export function listWiredCallSiteFiles(
  sources: readonly SourceFile[],
  scopes: readonly TelemetryExemptScope[] = TELEMETRY_EXEMPT_SCOPES,
  fileExemptions: readonly TelemetryFileExemption[] = TELEMETRY_FILE_EXEMPTIONS,
): string[] {
  return sources
    .filter(
      (source) =>
        isSweepTarget(source.path) &&
        !isExempt(source.path, scopes, fileExemptions) &&
        findAiSdkCallImports(source.content).length > 0,
    )
    .map((source) => source.path)
    .sort();
}

/**
 * Exemption and seam-registry entries that no longer match reality: a
 * per-file exemption or seam file that does not exist, or an exempt
 * scope prefix containing no files. Empty = clean; anything else fails the
 * sweep so a rename/move must update the registry.
 */
export function findStaleExemptions(
  realPaths: readonly string[],
  seams: readonly TelemetryPassthroughSeam[] = TELEMETRY_PASSTHROUGH_SEAMS,
  scopes: readonly TelemetryExemptScope[] = TELEMETRY_EXEMPT_SCOPES,
  fileExemptions: readonly TelemetryFileExemption[] = TELEMETRY_FILE_EXEMPTIONS,
): string[] {
  const paths = new Set(realPaths);
  const stale: string[] = [];
  for (const exemption of fileExemptions) {
    if (!paths.has(exemption.file)) stale.push(`file exemption: ${exemption.file}`);
  }
  for (const scope of scopes) {
    if (!realPaths.some((path) => path.startsWith(scope.prefix))) {
      stale.push(`scope exemption: ${scope.prefix}`);
    }
  }
  for (const seam of seams) {
    if (!paths.has(seam.file)) stale.push(`seam: ${seam.file}`);
  }
  return stale.sort();
}
