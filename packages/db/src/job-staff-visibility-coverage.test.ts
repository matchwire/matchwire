import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SourceFile } from "./choke-write-coverage";
import {
  findJobStaffVisibilityGaps,
  isJobsReaderSweepTarget,
  JOB_AXIS_ABSENT,
  JOB_AXIS_GATING_POSTURES,
  JOB_AXIS_SPELLINGS,
  JOB_AXIS_SWEEP_EXCLUSIONS,
  JOB_AXIS_SWEEP_SUBDIRECTORIES,
  JOB_STAFF_VISIBILITY_COVERAGE,
  JOB_STAFF_VISIBILITY_POSTURES,
  type JobStaffVisibilityEntry,
  modulesWithKnownGaps,
  referencesJobsAxis,
} from "./job-staff-visibility-coverage";

const dbSrc = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(dbSrc, "..", "..", "..");

function readDbSources(): SourceFile[] {
  const sources: SourceFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        sources.push({
          path: relative(repoRoot, full).split(sep).join("/"),
          content: readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(dbSrc);
  return sources;
}

// Read during collection so filesystem latency stays outside each test's timeout.
const DB_SOURCES = readDbSources();

const sweptModules = (): string[] =>
  DB_SOURCES.filter((source) => isJobsReaderSweepTarget(source.path))
    .map((source) => source.path.slice("packages/db/src/".length))
    .sort();

function expectDisjointness() {
  const overlap = Object.keys(JOB_STAFF_VISIBILITY_COVERAGE).filter((module) =>
    JOB_AXIS_ABSENT.includes(module),
  );
  expect(overlap).toEqual([]);
  expect([...new Set(JOB_AXIS_ABSENT)]).toHaveLength(JOB_AXIS_ABSENT.length);
}

describe("job-staff visibility coverage sweep (the PR gate)", () => {
  it("has no gaps of any kind against the real tree", () => {
    expect(findJobStaffVisibilityGaps(DB_SOURCES)).toEqual([]);
  });

  it("the ledger and JOB_AXIS_ABSENT partition the swept set exactly", () => {
    // The anti-vacuity shape. Not `toEqual([])` — a SET EQUALITY, which an
    // empty walk fails on one side and an empty ledger fails on the other.
    const classified = [
      ...new Set([...Object.keys(JOB_STAFF_VISIBILITY_COVERAGE), ...JOB_AXIS_ABSENT]),
    ].sort();
    expect(classified).toEqual(sweptModules());
    // Disjointness is the other half of "exactly one of".
    expectDisjointness();
  });

  it("cannot be green over a trivial scan set or a trivial classification", () => {
    // Every hardcoded list that SCOPES the walk gets its own floor: a gate
    // that swept nothing, or classified nothing, must not read as covered.
    expect(sweptModules().length).toBeGreaterThanOrEqual(100);
    expect(JOB_AXIS_ABSENT.length).toBeGreaterThanOrEqual(50);
    expect(Object.keys(JOB_STAFF_VISIBILITY_COVERAGE).length).toBeGreaterThanOrEqual(50);
  });

  it("pins the lists that SCOPE the walk, so the partition cannot be narrowed silently", () => {
    // The partition is total over `isJobsReaderSweepTarget`, which is NARROWER
    // than what the walk reads — so the scoping lists need pins of their own or
    // a new subdirectory becomes a silent escape hatch: a module reading the
    // `jobs` table from `packages/db/src/reporting/` would need no row at all.
    const subdirectories = [
      ...new Set(
        DB_SOURCES.map((source) => source.path.slice("packages/db/src/".length))
          .filter((relativePath) => relativePath.includes("/"))
          .map((relativePath) => relativePath.slice(0, relativePath.indexOf("/"))),
      ),
    ].sort();
    expect(subdirectories).toEqual([...JOB_AXIS_SWEEP_SUBDIRECTORIES]);
    expect([...JOB_AXIS_SWEEP_EXCLUSIONS]).toEqual([
      "packages/db/src/schema.ts",
      "packages/db/src/job-visibility.ts",
      "packages/db/src/job-staff-visibility-coverage.ts",
    ]);
    for (const excluded of JOB_AXIS_SWEEP_EXCLUSIONS) {
      expect(isJobsReaderSweepTarget(excluded)).toBe(false);
    }
  });

  it("every posture in the registry is from the locked vocabulary", () => {
    for (const entry of Object.values(JOB_STAFF_VISIBILITY_COVERAGE)) {
      expect(JOB_STAFF_VISIBILITY_POSTURES).toContain(entry.posture);
    }
  });

  it("the posture vocabulary and the gating subset cannot be emptied silently", () => {
    // Identity, not membership: a posture classifying few modules is one a
    // "unused, delete it" edit would take out of the vocabulary with nothing
    // anywhere else going red.
    expect([...JOB_STAFF_VISIBILITY_POSTURES]).toEqual([
      "staff_gated",
      "candidate_side",
      "engine_internal",
      "room_scoped",
      "machine_thin",
      "explicit_invitation",
      "delegated_axis",
    ]);
    // Widening this set is how a delegation check stops meaning anything.
    expect([...JOB_AXIS_GATING_POSTURES]).toEqual(["staff_gated", "room_scoped"]);
  });

  it("the detector's spelling list is pinned by identity, reach included", () => {
    // Deleting a spelling narrows the FALSIFIER, which no other assertion
    // would notice — `contradicted_absence` simply stops firing. `reach`
    // rides the same pin: demoting a `direct` spelling to `ref` would quietly
    // disarm the `delegated_axis` contradiction check.
    expect(JOB_AXIS_SPELLINGS.map((spelling) => [spelling.id, spelling.reach])).toEqual([
      ["schema_named_import", "direct"],
      ["schema_namespace_access", "direct"],
      ["visibility_seam_import", "direct"],
      ["thread_subject_drizzle", "ref"],
      ["thread_subject_raw_sql", "ref"],
      ["table_job_foreign_key", "ref"],
    ]);
    // Every pattern is reused across many `.test()` calls, so a `g`/`y` flag
    // anywhere would carry `lastIndex` between unrelated modules.
    for (const spelling of JOB_AXIS_SPELLINGS) {
      expect(spelling.pattern.flags).toBe("");
    }
  });

  it("pins the modules that declare they do not meet their posture", () => {
    // Identity: a gap that is added, or removed while this list names it, is red here.
    expect(modulesWithKnownGaps()).toEqual([]);
  });

  it("still sees the anchor modules the earlier detectors were built for", () => {
    const readers = DB_SOURCES.filter(
      (source) => isJobsReaderSweepTarget(source.path) && referencesJobsAxis(source.content),
    );
    const paths = readers.map((source) => source.path);
    expect(paths).toContain("packages/db/src/job-posting.ts");
    expect(paths).toContain("packages/db/src/job-board.ts");
    // The seam-composing shape: the module does not name the `jobs` table, so
    // a table-only detector would call it a non-reader.
    expect(paths).toContain("packages/db/src/org-brief-defaults.ts");
    // The thread-subject shape, which no table-keyed spelling reaches.
    expect(paths).toContain("packages/db/src/messaging.ts");
  });
});

describe("recall does not depend on spelling", () => {
  const absentFixture: SourceFile = {
    path: "packages/db/src/quiet.ts",
    content: "export const RETRY_CEILING = 3;\n",
  };
  const ledgerFixture: SourceFile = {
    path: "packages/db/src/job-board.ts",
    content: 'import { jobs } from "./schema";',
  };
  const board = {
    "job-board.ts": JOB_STAFF_VISIBILITY_COVERAGE["job-board.ts"] as JobStaffVisibilityEntry,
  };

  it("fails a module that names neither the axis nor the word `job` anywhere", () => {
    // Staff visibility cannot be inferred from organization membership alone.
    const newcomer: SourceFile = {
      path: "packages/db/src/brand-new-module.ts",
      content: "export function seatOf(rowId: string): string {\n  return rowId.slice(0, 8);\n}\n",
    };
    for (const spelling of JOB_AXIS_SPELLINGS) {
      expect(spelling.pattern.test(newcomer.content)).toBe(false);
    }
    expect(findJobStaffVisibilityGaps([ledgerFixture, newcomer], board, [])).toEqual([
      { kind: "unclassified_module", module: "brand-new-module.ts" },
    ]);
  });

  it("passes the same module once someone claims it as axis-free", () => {
    expect(findJobStaffVisibilityGaps([ledgerFixture, absentFixture], board, ["quiet.ts"])).toEqual(
      [],
    );
  });

  it("falsifies an axis-free claim when a spelling of the axis is present", () => {
    expect(
      findJobStaffVisibilityGaps(
        [ledgerFixture, { ...absentFixture, content: 'import { jobs } from "./schema";' }],
        board,
        ["quiet.ts"],
      ),
    ).toEqual([
      { kind: "contradicted_absence", module: "quiet.ts", spelling: "schema_named_import" },
    ]);
  });

  it("fails a module claimed by both halves of the partition", () => {
    expect(findJobStaffVisibilityGaps([ledgerFixture], board, ["job-board.ts"])).toEqual([
      { kind: "double_classified", module: "job-board.ts" },
    ]);
  });

  it("fails a classification naming a module the walk never saw", () => {
    expect(findJobStaffVisibilityGaps([ledgerFixture], board, ["deleted-yesterday.ts"])).toEqual([
      { kind: "stale_entry", module: "deleted-yesterday.ts" },
    ]);
  });
});

describe("referencesJobsAxis (the falsifier)", () => {
  it("reads the table by named import and by namespace access", () => {
    expect(
      referencesJobsAxis('import { candidacies,\n  jobs,\n  persons } from "./schema";\n'),
    ).toBe(true);
    expect(
      referencesJobsAxis('import * as schema from "./schema";\nconst t = schema.jobs;\n'),
    ).toBe(true);
  });

  it("reads the seam import, but not the barrel's seam RE-EXPORT", () => {
    expect(referencesJobsAxis('import { jobRefVisibilitySql } from "./job-visibility";\n')).toBe(
      true,
    );
    expect(
      referencesJobsAxis(
        'export {\n  CANDIDATE_OR_ENGINE_VIEWER,\n  type JobPostingViewer,\n} from "./job-visibility";\n',
      ),
    ).toBe(false);
  });

  it("reads a thread's subject as the job ref in BOTH dialects", () => {
    expect(referencesJobsAxis("const kind = threads.subjectKind;\n")).toBe(true);
    expect(referencesJobsAxis("const ref = threads.subjectRef;\n")).toBe(true);
    expect(referencesJobsAxis("sql`where threads.subject_kind = 'job'`\n")).toBe(true);
    expect(referencesJobsAxis("sql`select threads.subject_ref from threads`\n")).toBe(true);
  });

  it("reads any table's job foreign key in both dialects", () => {
    expect(referencesJobsAxis("eq(requisitions.jobId, input.jobId)\n")).toBe(true);
    expect(referencesJobsAxis("sql`join interests on interests.job_id = r.id`\n")).toBe(true);
  });

  it("does not fire on the erasure-coverage shape: another table's subject_ref plus prose", () => {
    // The negative pole that killed a coarse /subject_ref/: the real referent
    // was `notification_deliveries.subject_ref` and classification prose.
    expect(
      referencesJobsAxis(
        'import { notificationDeliveries } from "./schema";\n' +
          "// Each delivery classifies its notification_deliveries.subject_ref by kind;\n" +
          "// job subjects resolve their titles through the posting choke elsewhere.\n" +
          "const ref = notificationDeliveries.subjectRef;\n",
      ),
    ).toBe(false);
  });

  it("does not misread sibling identifiers or the plural noun in prose", () => {
    expect(
      referencesJobsAxis(
        'import { jobStaffAssignments, jobVersions } from "./schema";\n// prose: jobs are listed elsewhere\n',
      ),
    ).toBe(false);
  });

  it("is stateless across calls (no lastIndex carry between the pinned patterns)", () => {
    const content = "eq(requisitions.jobId, id)\n";
    expect(referencesJobsAxis(content)).toBe(true);
    expect(referencesJobsAxis(content)).toBe(true);
  });
});

describe("the sweep scope excludes tests, the schema, the seam and this ledger", () => {
  it("keeps the excluded sites and the nested directories out of the partition", () => {
    const gaps = findJobStaffVisibilityGaps(
      [
        { path: "packages/db/src/job-board.ts", content: 'import { jobs } from "./schema";' },
        { path: "packages/db/src/some.test.ts", content: 'import { jobs } from "./schema";' },
        { path: "packages/db/src/schema.ts", content: "export const jobs = pgTable(…);" },
        { path: "packages/db/src/job-visibility.ts", content: 'import { jobs } from "./schema";' },
        {
          path: "packages/db/src/job-staff-visibility-coverage.ts",
          content: 'import { jobs } from "./schema";',
        },
        { path: "packages/db/src/testing/harness.ts", content: 'import { jobs } from "./schema";' },
        { path: "packages/db/src/scripts/seed.ts", content: 'import { jobs } from "./schema";' },
      ],
      { "job-board.ts": JOB_STAFF_VISIBILITY_COVERAGE["job-board.ts"] as JobStaffVisibilityEntry },
      [],
    );
    expect(gaps).toEqual([]);
  });
});

describe("delegated_axis is a machine-checked claim, not prose", () => {
  const swept: SourceFile[] = [
    {
      path: "packages/db/src/delegator.ts",
      // Holds a job REF and imports its delegate — the shape a real
      // `delegated_axis` module has.
      content: 'import { recipientsFor } from "./gate";\nconst ref = threads.subjectRef;\n',
    },
    { path: "packages/db/src/gate.ts", content: 'import { jobs } from "./schema";' },
  ];
  const gate = (overrides: Partial<JobStaffVisibilityEntry> = {}): JobStaffVisibilityEntry => ({
    posture: "staff_gated",
    rationale: "The gating module.",
    ...overrides,
  });
  const ledger = (
    delegator: Partial<JobStaffVisibilityEntry>,
    gateEntry: JobStaffVisibilityEntry = gate(),
  ): Record<string, JobStaffVisibilityEntry> => ({
    "delegator.ts": {
      posture: "delegated_axis",
      rationale: "Composes nothing; the gate produces its sets.",
      ...delegator,
    },
    "gate.ts": gateEntry,
  });

  it("accepts a delegation to a gating, ungapped ledger row", () => {
    expect(findJobStaffVisibilityGaps(swept, ledger({ delegatesTo: ["gate.ts"] }), [])).toEqual([]);
  });

  it("fails a delegate that is not a ledger key at all", () => {
    // Also `unimported_delegation` — an imaginary module is not imported
    // either. The one under test is the resolution failure.
    expect(
      findJobStaffVisibilityGaps(swept, ledger({ delegatesTo: ["imaginary.ts"] }), []),
    ).toContainEqual({
      kind: "unresolved_delegation",
      module: "delegator.ts",
      delegate: "imaginary.ts",
    });
  });

  it("fails a delegate whose posture does not gate the axis", () => {
    for (const posture of ["candidate_side", "engine_internal", "explicit_invitation"] as const) {
      expect(
        findJobStaffVisibilityGaps(
          swept,
          ledger({ delegatesTo: ["gate.ts"] }, gate({ posture })),
          [],
        ),
      ).toEqual([
        { kind: "non_gating_delegation", module: "delegator.ts", delegate: "gate.ts", posture },
      ]);
    }
  });

  it("fails a delegation CHAIN — delegated_axis is not itself a gate", () => {
    // Otherwise a ring of modules each points at the next and nobody gates.
    expect(
      findJobStaffVisibilityGaps(
        swept,
        ledger(
          { delegatesTo: ["gate.ts"] },
          gate({ posture: "delegated_axis", delegatesTo: ["delegator.ts"] }),
        ),
        [],
      ),
    ).toContainEqual({
      kind: "non_gating_delegation",
      module: "delegator.ts",
      delegate: "gate.ts",
      posture: "delegated_axis",
    });
  });

  it("fails a delegate that declares it does not meet its own posture", () => {
    // The laundering hole: `gate.ts` has a gating posture AND a known gap, so
    // the delegation would otherwise read as covered on both rows at once.
    expect(
      findJobStaffVisibilityGaps(
        swept,
        ledger(
          { delegatesTo: ["gate.ts"] },
          gate({ knownGap: { issue: "#1", what: "takes no viewer" } }),
        ),
        [],
      ),
    ).toEqual([{ kind: "delegation_to_known_gap", module: "delegator.ts", delegate: "gate.ts" }]);
  });

  it("fails delegated_axis with no delegate, and delegatesTo on any other posture", () => {
    expect(findJobStaffVisibilityGaps(swept, ledger({}), [])).toEqual([
      {
        kind: "malformed_delegation",
        module: "delegator.ts",
        why: "delegated_axis without delegatesTo",
      },
    ]);
    expect(
      findJobStaffVisibilityGaps(
        swept,
        ledger({ posture: "staff_gated", delegatesTo: ["gate.ts"] }),
        [],
      ),
    ).toEqual([
      {
        kind: "malformed_delegation",
        module: "delegator.ts",
        why: "delegatesTo on posture staff_gated",
      },
    ]);
  });

  it("fails a delegated_axis module that reaches the table or the seam ITSELF", () => {
    // The first arm of the claim — "composes no job read of its own". Without
    // this, a module could import `jobs` and read it directly while its row
    // said the gate produces its sets, and only the SECOND half of the claim
    // was ever checked. Holding a REF stays fine; that is what these modules do.
    for (const [spelling, line] of [
      ["schema_named_import", 'import { jobs } from "./schema";'],
      ["schema_namespace_access", "const t = schema.jobs;"],
      ["visibility_seam_import", 'import { jobRefVisibilitySql } from "./job-visibility";'],
    ] as const) {
      const leaking: SourceFile[] = [
        {
          path: "packages/db/src/delegator.ts",
          content: `import { recipientsFor } from "./gate";\n${line}\nconst ref = threads.subjectRef;\n`,
        },
        swept[1] as SourceFile,
      ];
      expect(findJobStaffVisibilityGaps(leaking, ledger({ delegatesTo: ["gate.ts"] }), [])).toEqual(
        [{ kind: "contradicted_delegation", module: "delegator.ts", spelling }],
      );
    }
  });

  it("fails a delegation the module never actually imports", () => {
    // `delegatesTo` must be a relation, not a name that happens to resolve.
    const nominal: SourceFile[] = [
      { path: "packages/db/src/delegator.ts", content: "const ref = threads.subjectRef;\n" },
      swept[1] as SourceFile,
    ];
    expect(findJobStaffVisibilityGaps(nominal, ledger({ delegatesTo: ["gate.ts"] }), [])).toEqual([
      { kind: "unimported_delegation", module: "delegator.ts", delegate: "gate.ts" },
    ]);
  });

  it("fails a knownGap whose `what` says nothing", () => {
    expect(
      findJobStaffVisibilityGaps(
        swept,
        ledger(
          { delegatesTo: ["gate.ts"] },
          gate({ posture: "room_scoped", knownGap: { issue: "#1", what: "   " } }),
        ),
        [],
      ),
    ).toContainEqual({ kind: "malformed_known_gap", module: "gate.ts", issue: "#1" });
  });

  it("fails a knownGap that names no closing issue", () => {
    expect(
      findJobStaffVisibilityGaps(
        swept,
        ledger(
          { delegatesTo: ["gate.ts"] },
          gate({ posture: "room_scoped", knownGap: { issue: "later", what: "unspecified" } }),
        ),
        [],
      ),
    ).toContainEqual({ kind: "malformed_known_gap", module: "gate.ts", issue: "later" });
  });
});
