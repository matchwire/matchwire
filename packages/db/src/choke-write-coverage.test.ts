import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";
import {
  CHOKE_WRITE_PROTECTION,
  findChokeWriteViolations,
  findStaleProtectionKeys,
  isSweepTarget,
  listTableExportNames,
  type SourceFile,
} from "./choke-write-coverage";
import { listSchemaTables } from "./schema-tables";

/**
 * The DB-free choke-write sweep (ADR-0101) makes a
 * direct `.insert/.update/.delete` on a choke-point-owned table unmergeable
 * outside its owning module. Runs under `pnpm test` — the PR gate — with no
 * database; the behavioral counterparts are the per-domain integration
 * suites in the `db-int` lane.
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

// Read during collection to keep filesystem latency outside each test's timeout.
const REAL_SOURCES = readRealSources();
const REAL_SOURCE_PATHS = REAL_SOURCES.map((source) => source.path);

const exportNames = listTableExportNames();

/**
 * These tests regex-scan every source file in the repo — the walk and the reads
 * themselves happen once at module scope above — so their cost grows with the
 * repo and spikes when the other packages' suites run in parallel. The budget
 * below is generous on purpose — it exists to bound a hang, not to police the
 * sweep's speed, and it is not where the reads' waiting is provisioned.
 */
const SWEEP_TIMEOUT_MS = 60_000;

describe("choke-write sweep over the real source tree (the PR gate)", () => {
  it(
    "no source outside the owning module writes a protected table",
    () => {
      expect(findChokeWriteViolations(REAL_SOURCES, CHOKE_WRITE_PROTECTION, exportNames)) //
        .toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("every registry key resolves to a schema table (no stale entries)", () => {
    expect(findStaleProtectionKeys(CHOKE_WRITE_PROTECTION, exportNames)).toEqual([]);
  });

  it(
    "every declared owner exists in the sweep scope (a module rename must update the registry)",
    () => {
      const realPaths = new Set(REAL_SOURCE_PATHS);
      const missing = Object.entries(CHOKE_WRITE_PROTECTION)
        .flatMap(([table, entry]) => entry.owners.map((owner) => ({ table, owner })))
        .filter(({ owner }) => !realPaths.has(owner));
      expect(missing).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "the sweep scope is non-trivial and covers the owning modules themselves",
    () => {
      const paths = REAL_SOURCE_PATHS;
      // Guards against a silent walk regression that would green-wash the gate.
      expect(paths.length).toBeGreaterThan(100);
      expect(paths).toContain("packages/db/src/consent.ts");
      expect(paths).toContain("apps/web/app/root.tsx");
      // The rag package's reindexer is inside the walk: the chunks
      // seat is only as good as the sweep's reach over packages/rag/src.
      expect(paths).toContain("packages/rag/src/reindex.ts");
    },
    SWEEP_TIMEOUT_MS,
  );
});

describe("findChokeWriteViolations (fixture-injected)", () => {
  it("reports .insert/.update/.delete on a protected table from a non-owner path", () => {
    const sources: SourceFile[] = [
      {
        path: "apps/web/app/rogue.server.ts",
        content:
          'import { consentRecords } from "@matchwire/db";\nawait db.insert(consentRecords).values({});\n',
      },
      {
        path: "packages/jobs/src/rogue.ts",
        content: "await tx\n  .update(jobs)\n  .set({ status: 'archived' });\n",
      },
      {
        path: "packages/db/src/rogue.ts",
        content: "await tx.delete(impressions).where(eq(impressions.id, id));\n",
      },
    ];
    expect(findChokeWriteViolations(sources, CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
      { file: "apps/web/app/rogue.server.ts", table: "consent_records", verb: "insert", line: 2 },
      { file: "packages/db/src/rogue.ts", table: "impressions", verb: "delete", line: 1 },
      { file: "packages/jobs/src/rogue.ts", table: "jobs", verb: "update", line: 2 },
    ]);
  });

  it("reports a stray match_rankings write outside its owner, and allows the owner", () => {
    const rogue =
      'import { matchRankings } from "@matchwire/db";\nawait tx.insert(matchRankings).values(rows);\n';
    expect(
      findChokeWriteViolations(
        [{ path: "packages/rag/src/rogue.ts", content: rogue }],
        CHOKE_WRITE_PROTECTION,
        exportNames,
      ),
    ).toEqual([
      { file: "packages/rag/src/rogue.ts", table: "match_rankings", verb: "insert", line: 2 },
    ]);
    expect(
      findChokeWriteViolations(
        [{ path: "packages/db/src/match-rankings.ts", content: rogue }],
        CHOKE_WRITE_PROTECTION,
        exportNames,
      ),
    ).toEqual([]);
  });

  it("reports the schema.-qualified form too", () => {
    const sources: SourceFile[] = [
      {
        path: "apps/backend/src/rogue.ts",
        content: "await db.insert(schema.matchOutcomes).values(row);\n",
      },
    ];
    expect(findChokeWriteViolations(sources, CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
      { file: "apps/backend/src/rogue.ts", table: "match_outcomes", verb: "insert", line: 1 },
    ]);
  });

  it("allows the same write inside an owner module (multi-owner included)", () => {
    const sources: SourceFile[] = [
      {
        path: "packages/db/src/consent.ts",
        content: "await tx.insert(consentRecords).values(record);\n",
      },
      // org_memberships has several declared owners — these two are both allowed.
      {
        path: "packages/db/src/org.ts",
        content: "await tx.insert(orgMemberships).values(row);\n",
      },
      {
        path: "packages/db/src/staff-invitations.ts",
        content: "await tx.insert(orgMemberships).values(row);\n",
      },
    ];
    expect(findChokeWriteViolations(sources, CHOKE_WRITE_PROTECTION, exportNames)).toEqual([]);
  });

  it("does not report writes to non-protected tables or non-drizzle verbs", () => {
    const sources: SourceFile[] = [
      // A table with an export name but no seat (synthetic: every real table
      // holds a seat, so the unprotected case is pinned with a fixture export).
      {
        path: "apps/web/app/feed.server.ts",
        content: "await db.insert(feedPosts).values(post);\n",
      },
      // Structurally similar but not a table write.
      {
        path: "apps/backend/src/hashing.ts",
        content: 'createHash("sha256").update(secret).digest("hex");\nseen.delete(key);\n',
      },
      // A longer identifier must not match a protected export by prefix.
      {
        path: "apps/backend/src/lookalike.ts",
        content: "await db.insert(jobsArchive).values(rows);\n",
      },
    ];
    expect(
      findChokeWriteViolations(sources, CHOKE_WRITE_PROTECTION, {
        ...exportNames,
        feedPosts: "feed_posts",
      }),
    ).toEqual([]);
  });

  it("candidate auth realm: a write outside the audited owners is reported, the owners are not", () => {
    const rogue: SourceFile[] = [
      {
        path: "apps/web/app/rogue.server.ts",
        content:
          "await db.update(candidateAuthUsers).set({ personId }).where(eq(candidateAuthUsers.id, id));\n",
      },
      {
        path: "packages/jobs/src/rogue.ts",
        content: "await tx.insert(orgStaffInvitations).values(row);\n",
      },
    ];
    expect(findChokeWriteViolations(rogue, CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
      {
        file: "apps/web/app/rogue.server.ts",
        table: "candidate_auth_users",
        verb: "update",
        line: 1,
      },
      {
        file: "packages/jobs/src/rogue.ts",
        table: "org_staff_invitations",
        verb: "insert",
        line: 1,
      },
    ]);
    // The owners registered at their real addresses outside packages/db.
    const owned: SourceFile[] = [
      { path: "apps/web/app/session.server.ts", content: rogue[0]?.content ?? "" },
      {
        path: "apps/web/app/auth/welcome-claim.server.ts",
        content: "await tx.insert(candidateAuthVerifications).values(token);\n",
      },
      { path: "packages/db/src/delete-person.ts", content: rogue[1]?.content ?? "" },
    ];
    expect(findChokeWriteViolations(owned, CHOKE_WRITE_PROTECTION, exportNames)).toEqual([]);
  });

  it("profile history, issuer registry, protected attributes: non-owner writes are reported", () => {
    const sources: SourceFile[] = [
      {
        path: "apps/backend/src/rogue.ts",
        content: "await db.insert(profileVersions).values({ personId, version, resume });\n",
      },
      {
        path: "apps/web/app/rogue.server.ts",
        content: "await db.delete(trustedIssuers).where(eq(trustedIssuers.id, id));\n",
      },
      // Zero owners: red from ANY path, the owning package included.
      {
        path: "packages/db/src/rogue.ts",
        content: "await tx.insert(protectedAttributes).values({ personId, kind });\n",
      },
    ];
    expect(findChokeWriteViolations(sources, CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
      { file: "apps/backend/src/rogue.ts", table: "profile_versions", verb: "insert", line: 1 },
      { file: "apps/web/app/rogue.server.ts", table: "trusted_issuers", verb: "delete", line: 1 },
      {
        file: "packages/db/src/rogue.ts",
        table: "restricted.protected_attributes",
        verb: "insert",
        line: 1,
      },
    ]);
  });

  it("chunks: a rag-side write outside the reindexer is reported, the reindexer is not", () => {
    const write = "await db.insert(chunks).values(rows);\n";
    expect(
      findChokeWriteViolations(
        [{ path: "packages/rag/src/rogue.ts", content: write }],
        CHOKE_WRITE_PROTECTION,
        exportNames,
      ),
    ).toEqual([{ file: "packages/rag/src/rogue.ts", table: "chunks", verb: "insert", line: 1 }]);
    // The bare name proves the detector reaches the rag path; the real
    // reindexer imports `chunks as chunksTable`, which the regex cannot
    // follow (ADR-0101's stated limit) — the seat is the writer ledger.
    expect(
      findChokeWriteViolations(
        [{ path: "packages/rag/src/reindex.ts", content: write }],
        CHOKE_WRITE_PROTECTION,
        exportNames,
      ),
    ).toEqual([]);
  });

  it("talent pools and evaluations: non-owner writes are reported", () => {
    const sources: SourceFile[] = [
      {
        path: "apps/web/app/rogue.server.ts",
        content: "await db.insert(talentPoolMembers).values({ poolId, personId });\n",
      },
      {
        path: "packages/mcp/src/rogue.ts",
        content:
          "await db.update(candidateEvaluations).set({ verdict }).where(eq(candidateEvaluations.id, id));\n",
      },
    ];
    expect(findChokeWriteViolations(sources, CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
      {
        file: "apps/web/app/rogue.server.ts",
        table: "talent_pool_members",
        verb: "insert",
        line: 1,
      },
      {
        file: "packages/mcp/src/rogue.ts",
        table: "candidate_evaluations",
        verb: "update",
        line: 1,
      },
    ]);
    // The retired grade-capture stream left the schema with its table; no seat remains.
    expect(CHOKE_WRITE_PROTECTION).not.toHaveProperty("evaluation_events");
  });

  it("a stale registry key (renamed/dropped table) is reported by name", () => {
    const protection = {
      ...CHOKE_WRITE_PROTECTION,
      dropped_table: { owners: ["packages/db/src/consent.ts"], adr: "ADR-0067" },
    };
    expect(findStaleProtectionKeys(protection, exportNames)).toEqual(["dropped_table"]);
  });
});

describe("isSweepTarget (the scope filter)", () => {
  it("permits the owned quality fixture but rejects the same write in adjacent source", () => {
    const paths = [
      "apps/backend/src/testing/quality-world.ts",
      "apps/backend/src/testing/other-helper.ts",
      "apps/backend/src/quality-world.ts",
    ];
    const violations = findChokeWriteViolations(
      paths
        .filter(isSweepTarget)
        .map((path) => ({ path, content: "await db.insert(persons).values(record);" })),
      CHOKE_WRITE_PROTECTION,
      exportNames,
    );
    expect(violations.map((violation) => violation.file)).toEqual(paths.slice(1).sort());
  });
  // Build output is not this filter's to drop: the walk never lists it
  // (testing/generated-names.test.ts plants every name and reads none back).
  it("excludes tests, the db harness, db scripts and the e2e app", () => {
    const excluded = [
      "packages/db/src/consent.integration.test.ts",
      "packages/db/src/choke-write-coverage.test.ts",
      "apps/web/app/routes/home.test.tsx",
      "packages/db/src/testing/fixtures.ts",
      "packages/rag/src/testing/golden-retrieval/run.ts",
      "apps/web/app/testing/derived-filled-job.ts",
      "apps/backend/src/testing/quality-world.ts",
      "packages/db/src/scripts/seed-org.ts",
      "apps/web-e2e/src/rogue.ts",
      "packages/db/drizzle/0001_x.sql",
      "docs/decisions/0101-x.md",
    ];
    expect(excluded.filter(isSweepTarget)).toEqual([]);
  });

  it("includes app and package source", () => {
    const included = [
      "apps/web/app/candidates.server.ts",
      "apps/backend/src/index.ts",
      "apps/backend/src/testing/other-helper.ts",
      "apps/backend/src/quality-world.ts",
      "packages/db/src/consent.ts",
      "packages/vc/src/testing/fixtures.ts", // only the db/rag harness dirs are carved out
    ];
    expect(included.filter(isSweepTarget)).toEqual(included);
  });
});

describe("staff auth realm registration (ADR-0186)", () => {
  it("the registered staff_auth_* keys match the schema's staff_auth_* tables by identity", () => {
    const schemaStaffAuthTables = listSchemaTables().filter((table) =>
      table.startsWith("staff_auth_"),
    );
    const registeredStaffAuthKeys = Object.keys(CHOKE_WRITE_PROTECTION)
      .filter((table) => table.startsWith("staff_auth_"))
      .sort();
    // Identity on both sides, not a cardinality floor: a new staff_auth_*
    // table must be registered here (or its exclusion argued in an ADR), and
    // the literal list below keeps a prefix typo from passing as [] === [].
    expect(schemaStaffAuthTables).toEqual([
      "staff_auth_accounts",
      "staff_auth_oauth_access_tokens",
      "staff_auth_oauth_client_assertions",
      "staff_auth_oauth_client_resources",
      "staff_auth_oauth_clients",
      "staff_auth_oauth_consents",
      "staff_auth_oauth_refresh_tokens",
      "staff_auth_oauth_resources",
      "staff_auth_passkeys",
      "staff_auth_sessions",
      "staff_auth_sso_providers",
      "staff_auth_two_factors",
      "staff_auth_users",
      "staff_auth_verifications",
    ]);
    expect(registeredStaffAuthKeys).toEqual(schemaStaffAuthTables);
  });
});

describe("candidate auth realm registration (ADR-0186)", () => {
  it("the registered candidate_auth_* keys match the schema's candidate_auth_* tables by identity", () => {
    const schemaCandidateAuthTables = listSchemaTables().filter((table) =>
      table.startsWith("candidate_auth_"),
    );
    const registeredCandidateAuthKeys = Object.keys(CHOKE_WRITE_PROTECTION)
      .filter((table) => table.startsWith("candidate_auth_"))
      .sort();
    // Identity on both sides, literal on both sides — the staff pin's shape.
    expect(schemaCandidateAuthTables).toEqual([
      "candidate_auth_accounts",
      "candidate_auth_oauth_access_tokens",
      "candidate_auth_oauth_client_assertions",
      "candidate_auth_oauth_client_resources",
      "candidate_auth_oauth_clients",
      "candidate_auth_oauth_consents",
      "candidate_auth_oauth_refresh_tokens",
      "candidate_auth_oauth_resources",
      "candidate_auth_passkeys",
      "candidate_auth_sessions",
      "candidate_auth_two_factors",
      "candidate_auth_users",
      "candidate_auth_verifications",
    ]);
    expect(registeredCandidateAuthKeys).toEqual(schemaCandidateAuthTables);
  });
});

describe("operator CLIs mint staff credentials through org.ts", () => {
  // Maintenance scripts can update display names directly.
  it("bootstrap-admin.ts and seed-acceptance.ts carry no direct staff_auth_* insert", () => {
    for (const script of ["bootstrap-admin.ts", "seed-acceptance.ts"]) {
      const content = readFileSync(join(repoRoot, "packages/db/src/scripts", script), "utf8");
      expect(content, `${script} must mint staff credentials via org.ts, not .insert()`) //
        .not.toMatch(/\.insert\(\s*(?:schema\.)?staffAuth(?:Users|Accounts)\b/);
    }
  });
});

describe("listTableExportNames", () => {
  it("derives the export identifier for every schema table", () => {
    expect(Object.keys(exportNames).sort()).toEqual(listSchemaTables());
    expect(exportNames.consent_records).toBe("consentRecords");
    expect(exportNames["restricted.protected_attributes"]).toBe("protectedAttributes");
  });
});

it("seats external-publication permission on the grant/withdraw choke and the outbox's delivery-instant stamp", () => {
  const table = "job_external_publications";
  const owners = [
    "packages/db/src/job-external-publication.ts",
    "packages/db/src/job-publication-outbox.ts",
  ];
  expect(CHOKE_WRITE_PROTECTION[table]).toEqual({ owners, adr: "ADR-0082/0234" });
  expect(exportNames[table]).toBe("jobExternalPublications");
  for (const name of ["jobExternalPublications", "schema.jobExternalPublications"]) {
    for (const verb of ["insert", "update", "delete"] as const) {
      const file = "packages/db/src/publication-probe.ts";
      const files = (path: string) => [{ path, content: `db.${verb}(${name})` }];
      expect(findChokeWriteViolations(files(file), CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
        { file, table, verb, line: 1 },
      ]);
      for (const owner of owners) {
        expect(findChokeWriteViolations(files(owner), CHOKE_WRITE_PROTECTION, exportNames)).toEqual(
          [],
        );
      }
    }
  }
});

it("seats the versioned publication outbox on its own module alone", () => {
  const table = "job_publication_outbox";
  const owner = "packages/db/src/job-publication-outbox.ts";
  expect(CHOKE_WRITE_PROTECTION[table]).toEqual({ owners: [owner], adr: "ADR-0234" });
  expect(exportNames[table]).toBe("jobPublicationOutbox");
  for (const name of ["jobPublicationOutbox", "schema.jobPublicationOutbox"]) {
    for (const verb of ["insert", "update", "delete"] as const) {
      const file = "packages/db/src/outbox-probe.ts";
      const files = (path: string) => [{ path, content: `db.${verb}(${name})` }];
      expect(findChokeWriteViolations(files(file), CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
        { file, table, verb, line: 1 },
      ]);
      expect(findChokeWriteViolations(files(owner), CHOKE_WRITE_PROTECTION, exportNames)).toEqual(
        [],
      );
    }
  }
});

it("seats the delivery receipts on their own module, which may not write the outbox (ADR-0251)", () => {
  const table = "job_publication_deliveries";
  const owner = "packages/db/src/job-publication-delivery.ts";
  expect(CHOKE_WRITE_PROTECTION[table]).toEqual({ owners: [owner], adr: "ADR-0251" });
  expect(exportNames[table]).toBe("jobPublicationDeliveries");
  const sweep = (path: string, content: string) =>
    findChokeWriteViolations([{ path, content }], CHOKE_WRITE_PROTECTION, exportNames);
  for (const verb of ["insert", "update", "delete"] as const) {
    const probe = "packages/jobs/src/delivery-probe.ts";
    expect(sweep(probe, `db.${verb}(jobPublicationDeliveries)`)).toEqual([
      { file: probe, table, verb, line: 1 },
    ]);
    expect(sweep(owner, `tx.${verb}(deliveries)\ndb.${verb}(jobPublicationDeliveries)`)).toEqual(
      [],
    );
    // The receipts' owner reads the outbox; a write to it from there is a bypass.
    expect(sweep(owner, `tx.${verb}(jobPublicationOutbox)`)).toEqual([
      { file: owner, table: "job_publication_outbox", verb, line: 1 },
    ]);
  }
  // The sweep reads a table by its export name, so the owner imports both
  // tables under those names: an alias would hide a write from it.
  const source = readFileSync(join(repoRoot, owner), "utf8");
  expect(source).toContain("import { jobPublicationDeliveries, jobPublicationOutbox }");
  expect(source).not.toMatch(/\bjobPublication(?:Outbox|Deliveries)\s+as\b/);
  expect(source).not.toMatch(/=\s*jobPublication(?:Outbox|Deliveries)\b/);
});

it("seats the public-job skill vocabulary on term-aggregates.ts alone (ADR-0242)", () => {
  // Identity pin: dropping the seat, or moving it to another owner, is red
  // here even though the sweep over the real tree stays green (no non-owner
  // writes exist today — a seat's absence is invisible to a sweep).
  const table = "job_skill_terms";
  const owner = "packages/db/src/term-aggregates.ts";
  expect(CHOKE_WRITE_PROTECTION[table]).toEqual({ owners: [owner], adr: "ADR-0242/0155" });
  expect(exportNames[table]).toBe("jobSkillTerms");
  for (const name of ["jobSkillTerms", "schema.jobSkillTerms"]) {
    for (const verb of ["insert", "update", "delete"] as const) {
      // The chokes' own caller must never write the vocabulary directly.
      const file = "packages/db/src/job-posting.ts";
      const files = (path: string) => [{ path, content: `db.${verb}(${name})` }];
      expect(findChokeWriteViolations(files(file), CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
        { file, table, verb, line: 1 },
      ]);
      expect(findChokeWriteViolations(files(owner), CHOKE_WRITE_PROTECTION, exportNames)).toEqual(
        [],
      );
    }
  }
});

it("seats external-publication history on the same grant/withdraw choke", () => {
  const table = "job_external_publication_changes";
  const owner = "packages/db/src/job-external-publication.ts";
  expect(CHOKE_WRITE_PROTECTION[table]).toEqual({ owners: [owner], adr: "ADR-0082" });
  expect(exportNames[table]).toBe("jobExternalPublicationChanges");
  for (const name of ["jobExternalPublicationChanges", "schema.jobExternalPublicationChanges"]) {
    for (const verb of ["insert", "update", "delete"] as const) {
      const file = "packages/db/src/publication-probe.ts";
      const files = (path: string) => [{ path, content: `db.${verb}(${name})` }];
      expect(findChokeWriteViolations(files(file), CHOKE_WRITE_PROTECTION, exportNames)).toEqual([
        { file, table, verb, line: 1 },
      ]);
      expect(findChokeWriteViolations(files(owner), CHOKE_WRITE_PROTECTION, exportNames)).toEqual(
        [],
      );
    }
  }
});
