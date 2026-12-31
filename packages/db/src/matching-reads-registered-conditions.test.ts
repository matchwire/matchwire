import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

// Matching can use registered conditions only. Inferring them from prose would change who
// appears.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * Read one source, memoized for the process. The census reads every module in the repo and several
 * assertions ask it more than once; the cache is a speed detail, not a semantic one — a vitest run is
 * a fresh process, so a planted probe is always seen.
 */
const sources = new Map<string, string>();
const read = (path: string) => {
  const cached = sources.get(path);
  if (cached !== undefined) return cached;
  const source = readFileSync(join(repoRoot, path), "utf8");
  sources.set(path, source);
  return source;
};

/**
 * Names the matching path must never touch: the summary lane's readers, writers, prompts and the
 * model seams. The last two entries of the first block are the TABLE names — the wire format's own
 * spelling, which a raw ``sql`job_fit_reports` `` rejoins the lane through without ever naming a
 * TypeScript export. `match-eligibility.ts` builds raw SQL, so that is the cheapest re-entry of all,
 * and the camelCase list alone was blind to it.
 */
const FORBIDDEN_IDENTIFIERS = [
  "getJobFitReport",
  "getJobBriefCriteria",
  "loadJobFitViewState",
  "jobFitReports",
  "jobBriefCriteria",
  "judgeJobFit",
  "deriveJobCriteria",
  "modelFor",
  "generateObject",
  "generateText",
  "job_fit_reports",
  "job_brief_criteria",
  // The generative seams' un-banned siblings. `modelFor` alone left `modelIdFor` (exported on the
  // same line of `packages/agent/src/index.ts`) and `generateObject`/`generateText` left
  // `streamObject`/`streamText` — the same call through a different door. `embedMany` is
  // deliberately NOT here: retrieval embeds, and `packages/rag/src/embed.ts` calls it today.
  "modelIdFor",
  "streamObject",
  "streamText",
  // The lane surface that lives in modules the census exempts (below) because those modules are
  // repo-wide registries, not lane modules: banning them by NAME is what buys each exemption, and
  // `LANE_CENSUS_EXEMPT`'s `names-banned` arm is red until every one of them is banned.
  // `packages/schema/src/queue.ts` — enqueuing a re-judge is how the matching path would start the
  // model lane without ever importing it.
  "JOB_FIT_REJUDGE_TASK",
  "JOB_FIT_REJUDGE_MAX_ATTEMPTS",
  "jobFitRejudgeJobKey",
  "jobFitRejudgeEnvelope",
  "JobFitRejudgePayload",
  // Check the profile module too. A save can enqueue work without importing the matching code
  // directly.
  "JOB_FIT_PERSON_REJUDGE_TASK",
  "JOB_FIT_PERSON_REJUDGE_MAX_ATTEMPTS",
  "jobFitPersonRejudgeJobKey",
  "jobFitPersonRejudgeEnvelope",
  "JobFitPersonRejudgePayload",
  // The two task names in the WIRE format's own spelling. `enqueueJobInTx` takes the task as a plain
  // string and `candidate-profile.ts` already imports it, so the literal is the cheapest re-entry of
  // all — the same reason the table names are listed beside their drizzle exports above.
  "agent:job_fit_scan",
  "agent:job_fit_rejudge",
  "agent:job_fit_person_rejudge",
  // `packages/db/src/assessment-digest.ts` — the two digests that exist only to decide when the
  // lane's models re-run (its other three digests are not lane surface and stay usable).
  "jobCriteriaInputDigest",
  "jobFitInputDigest",
] as const;

/**
 * The summary lane, defined ONCE as the set of MODULES that are it — in EVERY package it lives in,
 * because the lane is a lane, not a directory. Three bans are derived from this one list, and each
 * exists because the previous one was measured OPEN:
 *
 * - by import SPECIFIER (the basenames below) — catches `./job-fit-reports` in every import form,
 *   including a side-effect import and an `export … from` re-export;
 * - by every name these modules EXPORT, read off the modules themselves — catches the same code
 *   reached through a PACKAGE BARREL, which no specifier ban can see and which is the route the
 *   scanned modules already use (17 of the 30 `packages/rag/src/*.ts`
 *   modules import `from "@matchwire/db"` — measured 2026-09-07 — and `packages/db/src/index.ts`
 *   re-exports the DB lane modules);
 * - minus `LANE_EXPORT_EXEMPT`, because deriving from a MIXED module over-bans (below).
 *
 * A hand-written list is the thing that goes stale, and this guard proved it three times inside one
 * unit: the first version named `getJobFitReport` but not `countJobFitReadings`, its own sibling in
 * the same file; the second listed only the `packages/agent` half of the judge/derive prompts and
 * left the `packages/prompts` half — the modules its own docblock calls "the judge and derive
 * prompts" — unbanned, so `judgeJobFitPrompt` walked through (`judgeJobFit` does not match it: the
 * identifier pattern ends at a word boundary); the third omitted `packages/schema/src/job-fit.ts`,
 * the module that DEFINES the lane's payloads and folds, so `foldFitReading` and `seatFitJudgments`
 * were free for the taking. Deriving from the modules means an export not written yet is banned the
 * day it appears — and the census below is what keeps this LIST honest, since derivation can only
 * cover the files it is pointed at.
 *
 * Each module is read with `readFileSync`, so a rename makes this guard RED (ENOENT), never blind.
 */
const LANE_MODULE_PATHS: readonly string[] = [
  "packages/db/src/job-fit-reports.ts",
  "packages/db/src/job-brief-criteria.ts",
  "packages/db/src/job-fit-person-pairs.ts",
  "packages/db/src/job-fit-interest-pairs.ts",
  "packages/schema/src/job-fit.ts",
  "apps/web/app/lib/job-fit-view.ts",
  "apps/web/app/job-fit.server.ts",
  "packages/agent/src/judge-job-fit.ts",
  "packages/agent/src/derive-job-criteria.ts",
  "packages/prompts/src/judge-job-fit.ts",
  "packages/prompts/src/derive-job-criteria.ts",
  "packages/evals/src/judge-job-fit-dataset.ts",
  "packages/evals/src/derive-job-criteria-dataset.ts",
  "packages/jobs/src/job-fit-scan.ts",
];

/**
 * Lane modules that are NOT purely lane, and so are excluded from the SPECIFIER ban (they still feed
 * the name derivation). A specifier ban cannot see WHICH export you are importing, so on a mixed
 * module it fires on innocent code: `job-fit-view.ts` also holds `unconfirmedConditionsCount`, and
 * a scanned surface reaching for that count would go red for reading registered conditions. The
 * names that ARE lane surface in a mixed module stay banned by derivation, which is per-name and
 * therefore exact; what is given up is only the side-effect import of a module that has no side
 * effects. One ledger line per exception, like `LANE_EXPORT_EXEMPT`.
 */
const MIXED_LANE_MODULES: Record<string, string> = {
  "apps/web/app/lib/job-fit-view.ts":
    "Holds unconfirmedConditionsCount (registered-condition verdicts) beside the summary view builders; banned per-name instead.",
};

/** The basenames the specifier ban uses — derived from the paths, never spelled twice. */
function laneSpecifiers(): string[] {
  return [
    ...new Set(
      LANE_MODULE_PATHS.filter((path) => !(path in MIXED_LANE_MODULES)).map((path) =>
        basename(path, ".ts"),
      ),
    ),
  ].sort();
}

// Some files export unrelated helpers. Exclude each helper by name so new exports still require
// review.
const LANE_EXPORT_EXEMPT: Record<string, string> = {
  unconfirmedConditionsCount:
    "apps/web/app/lib/job-fit-view.ts counts CandidatePostingAssessment verdicts for registered conditions. It reads no reports or criteria rows. match-bands.tsx uses it for band B.",
  FIT_EXPOSURE_SURFACES:
    "packages/schema/src/queue.ts declares FIT_EXPOSURE_SURFACES for the three matched-candidate impression surfaces. Matching can use those constants even though packages/jobs/src/job-fit-scan.ts re-exports them. All other exports of that scan remain banned.",
};

const EXPORTED_DECLARATION =
  /^export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|interface|type|class|enum)\s+([A-Za-z0-9_$]+)/gm;

// A re-export can expose a reader without declaring a function here.
/** `export { a, type B, c as d }`, with or without a `from` clause. */
const EXPORTED_BLOCK = /^export\s*\{([^}]*)\}/gm;

/** `export * from "./x"` / `export * as ns from "./x"` — unenumerable, and therefore banned outright. */
const EXPORTED_STAR = /^export\s+\*/m;

/**
 * The name a block-export entry publishes: the `as` alias when there is one, else the local name.
 * `type` prefixes are stripped; anything that is not a bare identifier pair is ignored.
 */
function blockExportName(entry: string): string | undefined {
  const match = /^(?:type\s+)?([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(entry.trim());
  if (match === null) return undefined;
  return match[2] ?? match[1];
}

/** Every name one module exports, in source order. The ONE spelling of that read. */
function declaredExports(realPath: string): string[] {
  const source = read(realPath);
  const names: string[] = [];
  for (const [, name] of source.matchAll(EXPORTED_DECLARATION)) {
    if (name !== undefined) names.push(name);
  }
  for (const [, block] of source.matchAll(EXPORTED_BLOCK)) {
    for (const entry of (block ?? "").split(",")) {
      const name = blockExportName(entry);
      if (name !== undefined) names.push(name);
    }
  }
  return names;
}

function laneExportedNames(): string[] {
  const names = new Set<string>();
  for (const realPath of LANE_MODULE_PATHS) {
    for (const name of declaredExports(realPath)) {
      if (!(name in LANE_EXPORT_EXEMPT)) names.add(name);
    }
  }
  return [...names].sort();
}

/** Everything a scanned module may not name: the hand-written seams plus the derived lane surface. */
function bannedNames(): string[] {
  return [...new Set<string>([...FORBIDDEN_IDENTIFIERS, ...laneExportedNames()])];
}

// A known identifier in each file confirms that the scan reached it.
const EXPLICIT_SCAN_SET: ReadonlyArray<readonly [path: string, control: string]> = [
  ["packages/schema/src/candidate-assessment.ts", "assessCandidateAgainstPosting"],
  ["packages/schema/src/job-assessment.ts", "assessJobAgainstFrame"],
  ["packages/schema/src/candidate-facets.ts", "matchesCandidateSearchFacets"],
  ["packages/db/src/match-eligibility.ts", "matchEligibilitySql"],
  ["packages/db/src/job-frame.ts", "jobWithinDesiredLocations"],
  ["packages/db/src/candidate-profile.ts", "getCandidateProfile"],
  ["apps/web/app/lib/comparison-rows.ts", "resolveDesiredSalaryRows"],
  ["apps/web/app/components/candidate-room/match-card.tsx", "buildRoomMatchRows"],
  ["apps/web/app/components/assessment-labels.ts", "assessmentVerdictLabels"],
  ["apps/web/app/components/match-list.tsx", "MatchListRow"],
  // The proposal picker: the server folds the verdicts per proposable
  // job, the card combines them in the comparison line. Both read the fold
  // and neither may touch the summary lane.
  ["apps/web/app/intent.server.ts", "loadProposalOptionsForPerson"],
  ["apps/web/app/components/candidate-room/hands-card.tsx", "RoomProposeCard"],
  // The registered-condition rows: the projection reads the
  // per-rule three-valued judge, the stack renders its words — both on the
  // matching path's display side, neither may touch the summary lane.
  ["apps/web/app/lib/job-condition-rows.ts", "judgeJobConditionRule"],
  ["apps/web/app/components/job-condition-list.tsx", "buildJobConditionRows"],
];

/** The retrieval engine, every non-test module — derived from the directory, never listed by hand. */
function ragModules(): string[] {
  return readdirSync(join(repoRoot, "packages/rag/src"), { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.includes(".test."),
    )
    .map((entry) => `packages/rag/src/${entry.name}`)
    .sort();
}

/* ------------------------------------------------------------------------------------------------
 * The standing census (root cause N2). One walk, two questions.
 * ---------------------------------------------------------------------------------------------- */

/** The census walk's roots and pruning, pinned by identity below — a narrowed walk is a silent hole. */
const CENSUS_ROOTS = ["apps", "packages"] as const;
/** Generated output is left alone by name: the names this task's inputs negate (docs/decisions/0062). */
const GENERATED = generatedNames();
/** Not generated, and not walked: this census's own exclusion. */
const CENSUS_LOCAL_SKIP_DIRS: readonly string[] = ["drizzle"];

/** Every non-test TypeScript module under the census roots, sorted. Walked once per process. */
let censusModulesCache: string[] | undefined;
function censusModules(): string[] {
  if (censusModulesCache === undefined) censusModulesCache = walkCensusModules();
  return censusModulesCache;
}

function walkCensusModules(): string[] {
  const found: string[] = [];
  const visit = (relDir: string) => {
    for (const entry of readdirSync(join(repoRoot, relDir), { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        const isSkipped =
          GENERATED.directories.has(entry.name) || CENSUS_LOCAL_SKIP_DIRS.includes(entry.name);
        if (!isSkipped) visit(rel);
        continue;
      }
      const isNotCensusModule =
        !entry.isFile() ||
        GENERATED.files.has(entry.name) ||
        !/\.tsx?$/.test(entry.name) ||
        /\.(test|spec)\.tsx?$/.test(entry.name) ||
        entry.name.endsWith(".d.ts");
      if (isNotCensusModule) continue;
      found.push(rel);
    }
  };
  for (const root of CENSUS_ROOTS) visit(root);
  return found.sort();
}

/**
 * The lane's WORD STEMS, matched case-insensitively against a DECLARED EXPORT NAME with `_` removed —
 * so `JOB_FIT_SCAN_TASK`, `jobFitReportPayloadSchema` and `judgeJobFit` all answer.
 * Both spellings of judgment/judgement are here because the repo uses both. This is a SPELLING rule
 * over names, not a semantic one: it decides which modules the census asks about, and every answer is
 * either membership in `LANE_MODULE_PATHS` or a written line in `LANE_CENSUS_EXEMPT`.
 */
const LANE_NAME_STEMS = [
  "jobfit",
  "fitjudgment",
  "fitjudgement",
  "fitevidence",
  "fitreading",
  "fitline",
  "jobbriefcriteri",
  "jobcriteri",
] as const;

/** The lane's tables, in the wire format's own spelling. */
const LANE_TABLE_NAMES = ["job_fit_reports", "job_brief_criteria"] as const;

function laneNamedExports(path: string): string[] {
  return declaredExports(path).filter((name) => {
    const flat = name.toLowerCase().replaceAll("_", "");
    return LANE_NAME_STEMS.some((stem) => flat.includes(stem));
  });
}

/** A module the census asks about: it declares lane-spelled exports, or it names a lane table. */
let laneCensusHitsCache: string[] | undefined;
function laneCensusHits(): string[] {
  if (laneCensusHitsCache === undefined) laneCensusHitsCache = computeLaneCensusHits();
  return laneCensusHitsCache;
}

function computeLaneCensusHits(): string[] {
  return censusModules().filter((path) => {
    if (laneNamedExports(path).length > 0) return true;
    const source = read(path);
    return LANE_TABLE_NAMES.some((table) => identifierPattern(table).test(source));
  });
}

/**
 * Census hits that are deliberately NOT lane modules, one argued line each.
 *
 * - `names-banned` — a repo-wide registry that happens to hold lane surface. Making it a lane module
 *   would derive a ban from EVERY table (or every queue task, or every digest) in the repo, which
 *   over-bans catastrophically; instead its lane-spelled exports are banned by name, through
 *   `FORBIDDEN_IDENTIFIERS` or a lane module's exports, and the test below is red until all are.
 * - `table-name-only` — a coverage ledger that merely NAMES the tables in a row. It declares no lane
 *   export at all, and the test below is red if it ever does.
 */
const LANE_CENSUS_EXEMPT: Record<
  string,
  { kind: "names-banned" | "table-name-only"; reason: string }
> = {
  "packages/db/src/schema.ts": {
    kind: "names-banned",
    reason:
      "The whole DB schema — every table in one module. Its two lane exports are the drizzle tables jobFitReports / jobBriefCriteria, banned by name (and by their SQL spelling) in FORBIDDEN_IDENTIFIERS.",
  },
  "packages/schema/src/queue.ts": {
    kind: "names-banned",
    reason:
      "The repo-wide queue contract — every task envelope in one module. Its lane exports are the job_fit_rejudge and job_fit_person_rejudge tasks, keys, envelopes, payloads and retry budgets, banned by name: enqueuing a re-judge is how the matching path would start the model lane without importing it.",
  },
  "packages/db/src/assessment-digest.ts": {
    kind: "names-banned",
    reason:
      "Mixed by construction: five input digests, two of which (jobCriteriaInputDigest / jobFitInputDigest) exist only to decide when the lane's models re-run. Those two are banned by name; assessmentInputDigest and privateConditionsDigest stay available to the matching path.",
  },
  "packages/db/src/choke-write-coverage.ts": {
    kind: "table-name-only",
    reason:
      "A repo-wide coverage ledger: it names every table that must have a write choke, the lane's two among them. It declares no lane export and reads no row.",
  },
  "packages/db/src/erasure-coverage.ts": {
    kind: "table-name-only",
    reason:
      "A repo-wide coverage ledger: it names every table an erasure must reach, the lane's two among them. It declares no lane export and reads no row.",
  },
  "packages/db/src/fk-index-coverage.ts": {
    kind: "table-name-only",
    reason:
      "A repo-wide coverage ledger: it names every foreign key that must be indexed, job_fit_reports among them. It declares no lane export and reads no row.",
  },
  // A package can expose a reader indirectly through its entry point.
  "packages/agent/src/index.ts": {
    kind: "names-banned",
    reason:
      "The @matchwire/agent barrel: it republishes judgeJobFit / deriveJobCriteria with their deps types, every one already derived from the two agent lane modules it re-exports.",
  },
  "packages/db/src/index.ts": {
    kind: "names-banned",
    reason:
      "The @matchwire/db index re-exports names from the four DB modules in LANE_MODULE_PATHS and the two restricted digests. Banning those names lets matching code import unrelated DB exports.",
  },
  "packages/jobs/src/index.ts": {
    kind: "names-banned",
    reason:
      "@matchwire/jobs re-exports runJobFitScanForJob for the web test that follows interest through re-evaluation to the fit table. The registry already covers the original export in packages/jobs/src/job-fit-scan.ts.",
  },
  "packages/prompts/src/index.ts": {
    kind: "names-banned",
    reason:
      "The @matchwire/prompts barrel: it republishes judgeJobFitPrompt / deriveJobCriteriaPrompt and their vars types, already derived from the two prompt lane modules.",
  },
  "packages/schema/src/index.ts": {
    kind: "names-banned",
    reason:
      "The @matchwire/schema barrel: it republishes names of the job-fit contract module (the payload schemas, foldFitReading and seatFitJudgments among them), already derived from packages/schema/src/job-fit.ts.",
  },
};

/**
 * The scan set's own census population: the registered-condition verdict fold and its output type.
 * This is the axis the spec named ("the comparison table's condition rows"), so a module that
 * touches it either gets scanned or gets a line here. It does NOT claim to enumerate the whole
 * matching path — the SQL half is covered by the explicit `packages/db` entries and the derived
 * `packages/rag/src` walk.
 */
const VERDICT_FOLD_IDENTIFIERS = [
  "CandidatePostingAssessment",
  "assessCandidateAgainstPosting",
] as const;

/** Verdict-fold consumers that are deliberately NOT scanned, one argued line each. */
const SCAN_SET_CENSUS_EXEMPT: Record<string, string> = {
  "packages/schema/src/index.ts":
    "The package barrel: it re-exports names of many schema modules, the lane's job-fit.ts among them. The guard bans names exported by job-fit.ts so matching code can still import unrelated schemas from the package.",
  "apps/web/app/components/candidate-room/types.ts":
    "The room's prop types. It carries the summary lane's JobFitViewState through to the panel host beside the assessment, so it names lane surface by construction; it builds no row and reads no data.",
  "apps/web/app/components/match-bands.tsx":
    "This screen legitimately combines two sources. Band B shows registered condition verdicts and the fit band shows FitLineView. The rows below come from match-card.tsx, which the scan covers.",
  "apps/web/app/employer-decisions.server.ts":
    "The STAFF's own decision surface — the side of the line the maintainer's 2026-09-05 ruling keeps the summary lane alive on. It loads loadJobFitViewState on purpose.",
  "apps/web/app/routes/candidate-detail.tsx":
    "The staff route that renders that surface; same side of the line, same deliberate load.",
  "packages/db/src/testing/posting-candidate-alignment-table.ts":
    "Test code: the alignment tests' one verdict table, imported by both lanes' test files and by no product module. It builds no row a face shows and reads no data.",
};

const identifierPattern = (name: string) =>
  new RegExp(`(?<![A-Za-z0-9_$])${name}(?![A-Za-z0-9_$])`);

/**
 * A module specifier, however it is reached: `import … from "x"`, `import("x")`, `require("x")`.
 * The specifier must END at the banned name — `"./job-fit-reports"`, `"../job-fit-reports.js"`,
 * `"@matchwire/db/job-fit-reports"` all fire; `"./job-fit-reports-archive"` does not, because that
 * is a different module and this guard does not get to guess. The basename is escaped: one lane
 * module is `job-fit.server.ts`, and an unescaped `.` would quietly match a character it should not.
 */
const moduleSpecifierPattern = (moduleName: string) =>
  new RegExp(
    `(?:from|import|require)\\s*\\(?\\s*["'](?:[^"']*/)?${moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.[jt]sx?)?["']`,
  );

function expectExemptNamesStillExported(derived: string[]) {
  const rawExports = LANE_MODULE_PATHS.flatMap(declaredExports);
  for (const exempt of Object.keys(LANE_EXPORT_EXEMPT)) {
    expect(rawExports, exempt).toContain(exempt);
    expect(derived, exempt).not.toContain(exempt);
  }
}

function expectBarrelRouteClosed(specifier: RegExp, scanSet: string[], junction: string) {
  expect(read("packages/db/src/index.ts")).not.toMatch(specifier);
  for (const name of ["enqueueProfileSaveReactions", "fitReportMaterialsChanged"]) {
    expect(read("packages/db/src/profile-save-reactions.ts")).toMatch(identifierPattern(name));
    expect(
      scanSet.filter(
        (path) =>
          path !== "packages/db/src/candidate-profile.ts" &&
          identifierPattern(name).test(read(path)),
      ),
      name,
    ).toEqual([]);
  }
  expect(junction).not.toMatch(identifierPattern("fitReportMaterialsChanged"));
}

function expectBlockFormRead() {
  expect(declaredExports("packages/jobs/src/job-fit-scan.ts")).toContain("FIT_EXPOSURE_SURFACES");
  expect(blockExportName("jobFitReports as fitReportsTable")).toBe("fitReportsTable");
  expect(blockExportName("type JobFitReport")).toBe("JobFitReport");
  expect(blockExportName("  spaced  ")).toBe("spaced");
}

function expectCensusFindsLane() {
  expect(laneCensusHits().length).toBeGreaterThanOrEqual(
    LANE_MODULE_PATHS.length + Object.keys(LANE_CENSUS_EXEMPT).length,
  );
  for (const path of LANE_MODULE_PATHS) expect(laneCensusHits(), path).toContain(path);
}

// Read during collection so filesystem latency stays outside each test's timeout.
for (const path of censusModules()) read(path);

describe("matching reads registered conditions only", () => {
  const scanSet = [...EXPLICIT_SCAN_SET.map(([path]) => path), ...ragModules()];

  it("pins the scan set: explicit paths by identity, the rag walk by derivation and floor", () => {
    expect(EXPLICIT_SCAN_SET.map(([path]) => path)).toEqual([
      "packages/schema/src/candidate-assessment.ts",
      "packages/schema/src/job-assessment.ts",
      "packages/schema/src/candidate-facets.ts",
      "packages/db/src/match-eligibility.ts",
      "packages/db/src/job-frame.ts",
      "packages/db/src/candidate-profile.ts",
      "apps/web/app/lib/comparison-rows.ts",
      "apps/web/app/components/candidate-room/match-card.tsx",
      "apps/web/app/components/assessment-labels.ts",
      "apps/web/app/components/match-list.tsx",
      "apps/web/app/intent.server.ts",
      "apps/web/app/components/candidate-room/hands-card.tsx",
      "apps/web/app/lib/job-condition-rows.ts",
      "apps/web/app/components/job-condition-list.tsx",
    ]);
    const rag = ragModules();
    expect(rag.length).toBeGreaterThanOrEqual(25);
    expect(rag).toContain("packages/rag/src/match.ts");
    expect(rag).toContain("packages/rag/src/match-precompute.ts");
    for (const path of scanSet) expect(read(path).length).toBeGreaterThan(0);
  });

  it("the spec's named row-builder path does not exist; match-card.tsx is the substitution", () => {
    // The approved spec named `components/candidate-room/match-list*.tsx`. There is no such file, and
    // a previous round quietly scanned the same-basename `components/match-list.tsx` instead. Pin the
    // absence: if a `candidate-room/match-list*.tsx` is ever added, this goes red and the new file has
    // to be argued into the scan set rather than silently inheriting a stale substitution.
    const roomFiles = readdirSync(join(repoRoot, "apps/web/app/components/candidate-room"));
    expect(roomFiles.filter((name) => name.startsWith("match-list"))).toEqual([]);
    expect(roomFiles).toContain("match-card.tsx");
    // And the substitution is not equivalent: only one of the two builds rows from the fold.
    expect(read("apps/web/app/components/candidate-room/match-card.tsx")).toMatch(
      identifierPattern("CandidatePostingAssessment"),
    );
    expect(read("apps/web/app/components/match-list.tsx")).not.toMatch(
      identifierPattern("CandidatePostingAssessment"),
    );
  });

  it("positive control: every explicit module contains the name it is known to use", () => {
    for (const [path, control] of EXPLICIT_SCAN_SET) {
      expect(read(path), path).toMatch(identifierPattern(control));
    }
    // The rag walk's own control: the engine composes the ONE eligibility seam.
    expect(read("packages/rag/src/match.ts")).toMatch(identifierPattern("matchEligibilitySql"));
  });

  it("the detector fires on a planted hit (spelling audit)", () => {
    for (const name of FORBIDDEN_IDENTIFIERS) {
      expect(`import { ${name} } from "./x";`).toMatch(identifierPattern(name));
      expect(`const my${name}Copy = 1;`).not.toMatch(identifierPattern(name));
    }
    // The table names have to fire through raw SQL, which is how they would come back.
    expect("await db.execute(sql`select 1 from job_fit_reports`);").toMatch(
      identifierPattern("job_fit_reports"),
    );
    expect('const t = "job_brief_criteria_archive";').not.toMatch(
      identifierPattern("job_brief_criteria"),
    );
  });

  it("the module ban fires on every import form, and each banned module still exists", () => {
    for (const realPath of LANE_MODULE_PATHS) {
      // ANCHOR: the ban names a real file. A rename makes this red, not blind.
      expect(read(realPath).length, realPath).toBeGreaterThan(0);
      // A star export publishes names this file cannot enumerate, so the derivation would silently
      // shrink. Refuse the input rather than derive a set that is wrong.
      expect(EXPORTED_STAR.test(read(realPath)), `${realPath} uses export * — unenumerable`).toBe(
        false,
      );
    }
    for (const moduleName of laneSpecifiers()) {
      const pattern = moduleSpecifierPattern(moduleName);
      for (const planted of [
        `import { anything } from "./${moduleName}";`,
        `import { anything } from "../${moduleName}";`,
        `import type { X } from "@matchwire/db/${moduleName}";`,
        `const m = await import("./${moduleName}.js");`,
        `const m = require("./${moduleName}");`,
      ]) {
        expect(planted, `${moduleName}: ${planted}`).toMatch(pattern);
      }
      // A different module that merely starts with the same words is not this one.
      expect(`import { x } from "./${moduleName}-archive";`).not.toMatch(pattern);
    }
    // The escaped dot is load-bearing: `job-fit.server` must not match `job-fitXserver`.
    expect('import { x } from "./job-fitXserver";').not.toMatch(
      moduleSpecifierPattern("job-fit.server"),
    );
  });

  it("no scanned module imports the summary lane, by any export name", () => {
    const offenders: string[] = [];
    for (const path of scanSet) {
      const source = read(path);
      for (const moduleName of laneSpecifiers()) {
        if (moduleSpecifierPattern(moduleName).test(source)) {
          offenders.push(`${path}: ${moduleName}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("pins the derived export ban: floor, known anchors, and the barrel route it exists to close", () => {
    const derived = laneExportedNames();
    // PER-FILE, not a total: a single floor over the whole set is decorative, because losing a
    // lane file still clears it on the others. Every lane module must contribute at least one
    // name, so a derivation that silently stops parsing ONE file goes red.
    for (const realPath of LANE_MODULE_PATHS) {
      const own = declaredExports(realPath);
      expect(own.length, `${realPath} contributed no export`).toBeGreaterThan(0);
      expect(
        own.some((name) => derived.includes(name) || name in LANE_EXPORT_EXEMPT),
        `${realPath} is not represented in the derived ban`,
      ).toBe(true);
    }
    // ANCHORS: at least one per lane module, among them the names a previous version of this guard
    // let through — `countJobFitReadings` (sibling in a listed file), `judgeJobFitPrompt` and
    // `deriveJobCriteriaPrompt` (the prompts half of the lane, which the identifier `judgeJobFit`
    // does NOT match because the pattern ends at a word boundary), `foldFitReading` and
    // `seatFitJudgments` (the contract module the list omitted entirely) — plus the two writers,
    // which would let the matching path WRITE to the summary lane.
    for (const anchor of [
      "getJobFitReport",
      "countJobFitReadings",
      "upsertJobFitReport",
      "getJobBriefCriteria",
      "upsertJobBriefCriteria",
      "buildJobFitView",
      "fitLineOf",
      "loadJobFitViewState",
      "foldFitReading",
      "seatFitJudgments",
      "jobFitReportPayloadSchema",
      "jobBriefCriteriaPayloadSchema",
      "judgeJobFit",
      "deriveJobCriteria",
      "judgeJobFitPrompt",
      "deriveJobCriteriaPrompt",
      "judgeJobFitGoldenCases",
      "deriveJobCriteriaGoldenCases",
      "runJobFitScan",
      // The per-person re-judgment's pair read and body — the matching path may not name
      // the read that orders the lane's work, nor the run itself.
      "listJobFitPairsForPerson",
      "runJobFitScanForPerson",
      // The interest leg's read — the third leg of the scan's universe. The matching path
      // may not name the read that decides which pairs the lane judges.
      "listInterestedPairsForOrganization",
    ]) {
      expect(derived, anchor).toContain(anchor);
    }
    // A mixed module buys its specifier-ban exemption by still being covered per NAME: its lane
    // exports must all be in the derived set, so dropping the specifier costs nothing but the
    // side-effect import.
    for (const [mixedPath, reason] of Object.entries(MIXED_LANE_MODULES)) {
      expect(LANE_MODULE_PATHS, mixedPath).toContain(mixedPath);
      expect(reason.length, mixedPath).toBeGreaterThan(20);
      expect(laneSpecifiers(), mixedPath).not.toContain(basename(mixedPath, ".ts"));
      for (const name of ["buildJobFitView", "fitLineOf"]) {
        expect(derived, `${mixedPath}: ${name}`).toContain(name);
      }
    }
    // The exemption ledger is a ledger, not a hole: every name argued out must still BE an export of
    // a lane module, so an entry whose export disappears (or is renamed) turns this red instead of
    // quietly widening what the guard permits.
    expectExemptNamesStillExported(derived);
    // The route this exists for: the scanned modules reach `packages/db` through the PACKAGE BARREL,
    // which re-exports the DB lane modules, so no specifier ban can see it.
    expect(read("packages/rag/src/match.ts")).toMatch(/from "@matchwire\/db"/);
    const barrel = read("packages/db/src/index.ts");
    for (const name of ["countJobFitReadings", "getJobFitReport", "getJobBriefCriteria"]) {
      expect(barrel, name).toMatch(identifierPattern(name));
    }
    // And it fires on the exact smuggle: a barrel import of a lane export, in a scanned module.
    const planted = `import { countJobFitReadings } from "@matchwire/db";`;
    expect(derived.some((name) => identifierPattern(name).test(planted))).toBe(true);
  });

  it("the company's matched-candidates face takes exactly ONE name from the lane — the hold's existence read — and never a reader, a table or a seam", () => {
    // `matched-candidates.ts` is not in the scan set (it is the company side of the match seam,
    // not the matching path), and it imports the lane module that answers "is this
    // pair's report written yet" so an interest reaches the company after its report. That is a
    // precedent — the first company face whose TIMING depends on the lane's table — so the
    // dependency is pinned by identity here: the day someone adds `getJobFitReport` or the table
    // beside it, this goes red instead of the face quietly starting to read verdicts.
    const face = read("packages/db/src/matched-candidates.ts");
    expect(face).toMatch(moduleSpecifierPattern("job-fit-interest-pairs"));
    const laneNamesUsed = laneExportedNames().filter((name) => identifierPattern(name).test(face));
    expect(laneNamesUsed).toEqual(["heldInterestPersonIdsInTx"]);
    for (const name of FORBIDDEN_IDENTIFIERS) {
      expect(face, name).not.toMatch(identifierPattern(name));
    }
  });

  it("no scanned module names a summary-lane reader, its prompts, or a model seam", () => {
    const banned = bannedNames();
    const offenders: string[] = [];
    for (const path of scanSet) {
      const source = read(path);
      for (const name of banned) {
        if (identifierPattern(name).test(source)) offenders.push(`${path}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the save's reactions are reachable from the save junction alone", () => {
    // `packages/db/src/profile-save-reactions.ts` enqueues the per-person re-judgment, and its entry
    // point cannot be a banned NAME: the save junction in `candidate-profile.ts` has to call it.
    // So the door is pinned by specifier instead — inside the scan set, that one module imports it and
    // nobody else does, in any import form. A second scanned importer is a matching-path module
    // starting the summary lane, and turns this red.
    const specifier = moduleSpecifierPattern("profile-save-reactions");
    expect(read("packages/db/src/profile-save-reactions.ts")).toMatch(
      identifierPattern("JOB_FIT_PERSON_REJUDGE_TASK"),
    );
    expect(scanSet.filter((path) => specifier.test(read(path)))).toEqual([
      "packages/db/src/candidate-profile.ts",
    ]);
    // And the junction reaches for exactly the one entry point — not the predicate, not a re-export.
    const junction = read("packages/db/src/candidate-profile.ts");
    expect(junction).toMatch(
      /import \{ enqueueProfileSaveReactions \} from "\.\/profile-save-reactions";/,
    );
    // The BARREL route, which no specifier ban can see: the module's exports carry no lane stem, so
    // the derived ban and the census never learn them. Pin both halves — the package barrel does not
    // republish the module, and no other scanned module names either export.
    expectBarrelRouteClosed(specifier, scanSet, junction);
    expect('import { x } from "./profile-save-reactions";').toMatch(specifier);
    expect('await import("../profile-save-reactions.js");').toMatch(specifier);
  });

  describe("the standing census (nothing may be missing from either list)", () => {
    it("pins the walk itself: roots, pruning, floor, and that it reaches every package it must", () => {
      expect(CENSUS_ROOTS).toEqual(["apps", "packages"]);
      expect(CENSUS_LOCAL_SKIP_DIRS).toEqual(["drizzle"]);
      const modules = censusModules();
      // A floor, because a census over nothing passes over nothing. The repo held 1247 non-test
      // modules on 2026-09-07; the floor is deliberately far below that so ordinary deletions do not
      // trip it, and far above what a broken walk would return.
      expect(modules.length).toBeGreaterThanOrEqual(900);
      // Reach: every package the lane and the scanned path actually live in must be walked, and each
      // of those is a directory depth the recursion has to survive.
      for (const path of [
        ...LANE_MODULE_PATHS,
        ...Object.keys(LANE_CENSUS_EXEMPT),
        ...Object.keys(SCAN_SET_CENSUS_EXEMPT),
        ...EXPLICIT_SCAN_SET.map(([p]) => p),
        ...ragModules(),
      ]) {
        expect(modules, path).toContain(path);
      }
      // Pruning is real (no build output walked) and tests are excluded (this file is not in it).
      expect(modules.some((path) => path.includes("/dist/"))).toBe(false);
      expect(modules).not.toContain("packages/db/src/matching-reads-registered-conditions.test.ts");
    });

    it("the stem rule answers for the names it exists to catch, and only those", () => {
      // SPELLING audit of the census's own detector — the same discipline the ban list gets.
      for (const [path, expected] of [
        ["packages/schema/src/job-fit.ts", "foldFitReading"],
        ["packages/jobs/src/job-fit-scan.ts", "runJobFitScan"],
        ["packages/db/src/schema.ts", "jobFitReports"],
        ["packages/schema/src/queue.ts", "jobFitRejudgeEnvelope"],
        ["packages/schema/src/queue.ts", "JOB_FIT_PERSON_REJUDGE_TASK"],
        ["packages/db/src/job-fit-person-pairs.ts", "listJobFitPairsForPerson"],
        ["packages/db/src/assessment-digest.ts", "jobFitInputDigest"],
      ] as const) {
        expect(laneNamedExports(path), path).toContain(expected);
      }
      // …and does not swallow the neighbours that share a module with lane surface.
      expect(laneNamedExports("packages/db/src/assessment-digest.ts")).not.toContain(
        "assessmentInputDigest",
      );
      expect(laneNamedExports("packages/schema/src/candidate-assessment.ts")).toEqual([]);
      // The BLOCK form is read, alias and all — the escape measured open in round 5.
      expectBlockFormRead();
      // THE STEM RULE'S LIMIT, pinned so the prose above cannot quietly become false. These are real
      // lane exports whose spelling no stem matches. They are covered today because they live INSIDE
      // listed lane modules, so the derivation reaches them by FILE, not by name. Widening the stems
      // to `criteri` / `fit` would drag the brief and evaluation vocabularies in wholesale, so the
      // limit is recorded instead of chased: a NEW module named this way would be invisible to the
      // census. That is the residue, written down where it can go stale loudly.
      for (const missed of [
        "CriteriaJudgmentView",
        "JUDGE_FIT_TIMEOUT_MS",
        "criteriaExtractionSchema",
        "FIT_PAIR_SCAN_LIMIT",
      ]) {
        const flat = missed.toLowerCase().replaceAll("_", "");
        expect(
          LANE_NAME_STEMS.some((stem) => flat.includes(stem)),
          `${missed} unexpectedly matches a stem — update the recorded limit`,
        ).toBe(false);
        expect(laneExportedNames(), missed).toContain(missed);
      }
    });

    it("LANE CENSUS: every module carrying lane surface is a lane module or an argued exemption", () => {
      const unaccounted = laneCensusHits().filter(
        (path) => !LANE_MODULE_PATHS.includes(path) && !(path in LANE_CENSUS_EXEMPT),
      );
      expect(unaccounted).toEqual([]);
      // Non-vacuous in the other direction: the walk must actually FIND the lane, not return [].
      expectCensusFindsLane();
    });

    it("the lane-census exemptions are a ledger, not a hole", () => {
      const hits = laneCensusHits();
      const banned = bannedNames();
      for (const [path, { kind, reason }] of Object.entries(LANE_CENSUS_EXEMPT)) {
        // A dead entry is a lie about the code: an exemption must name a module the census asks about.
        expect(hits, path).toContain(path);
        expect(LANE_MODULE_PATHS, path).not.toContain(path);
        expect(reason.length, path).toBeGreaterThan(60);
        if (kind === "names-banned") {
          const laneNames = laneNamedExports(path);
          expect(laneNames.length, path).toBeGreaterThan(0);
          for (const name of laneNames) expect(banned, `${path}: ${name}`).toContain(name);
        } else {
          // table-name-only: it may NAME the tables, but it must declare no lane export at all.
          expect(laneNamedExports(path), path).toEqual([]);
          expect(
            LANE_TABLE_NAMES.some((table) => identifierPattern(table).test(read(path))),
            path,
          ).toBe(true);
        }
      }
    });

    it("SCAN-SET CENSUS: every consumer of the verdict fold is scanned or an argued exemption", () => {
      const consumers = censusModules().filter((path) => {
        const source = read(path);
        return VERDICT_FOLD_IDENTIFIERS.some((name) => identifierPattern(name).test(source));
      });
      // Non-vacuous: the fold's own home and the row builder that started this finding are in it.
      expect(consumers).toContain("packages/schema/src/candidate-assessment.ts");
      expect(consumers).toContain("apps/web/app/components/candidate-room/match-card.tsx");
      const unaccounted = consumers.filter(
        (path) =>
          !scanSet.includes(path) &&
          !LANE_MODULE_PATHS.includes(path) &&
          !(path in SCAN_SET_CENSUS_EXEMPT),
      );
      expect(unaccounted).toEqual([]);
      for (const [path, reason] of Object.entries(SCAN_SET_CENSUS_EXEMPT)) {
        expect(consumers, path).toContain(path);
        expect(scanSet, path).not.toContain(path);
        expect(reason.length, path).toBeGreaterThan(60);
      }
    });
  });
});
