import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type ErasureCoverageInput,
  findErasureCoverageGaps,
  listAccountSweepEdges,
  listSchemaTableColumns,
  PERSON_ERASURE_CLASSIFICATION,
  realErasureCoverageInput,
} from "./erasure-coverage";
import { listSchemaTables } from "./schema-tables";

/**
 * The DB-free erasure coverage gate makes
 * "new person-touching table without an erasure posture" unmergeable. Runs
 * under `pnpm test` — the PR gate — with no database (ADR-0092; the
 * behavioral counterpart is `erase-person.integration.test.ts`).
 */

const drizzleDir = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
const migrationsSql = readdirSync(drizzleDir)
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => readFileSync(join(drizzleDir, file), "utf8"))
  .join("\n");

const real = (): ErasureCoverageInput => realErasureCoverageInput(migrationsSql);

describe("erasure coverage over the real schema + drizzle/*.sql (the PR gate)", () => {
  it("every schema table is classified and every declaration verifies", () => {
    expect(findErasureCoverageGaps(real())).toEqual([]);
  });

  it("classifies exactly the schema's tables (no more, no less)", () => {
    expect(Object.keys(PERSON_ERASURE_CLASSIFICATION).sort()).toEqual(listSchemaTables());
  });

  it("an unclassified new table fails by name", () => {
    const input = real();
    input.tables = [...input.tables, "synthetic_new_table"];
    input.columnsByTable = {
      ...input.columnsByTable,
      synthetic_new_table: ["id", "organization_id"],
    };
    expect(findErasureCoverageGaps(input)).toEqual([
      expect.objectContaining({ table: "synthetic_new_table", kind: "unclassified_table" }),
    ]);
  });

  it("a stale entry (classified table no longer in the schema) fails by name", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      dropped_table: { posture: "no_person_data", personColumns: [] },
    };
    expect(findErasureCoverageGaps(input)).toEqual([
      expect.objectContaining({ table: "dropped_table", kind: "stale_classification" }),
    ]);
  });

  it("an undeclared person-referencing column on a classified table fails (fixture-injected)", () => {
    const input = real();
    // A new `reviewer_token` column lands on `interests` without a matching
    // declaration — the column-level escape hatch must stay closed.
    input.columnsByTable = {
      ...input.columnsByTable,
      interests: [...(input.columnsByTable.interests ?? []), "reviewer_token"],
    };
    expect(findErasureCoverageGaps(input)).toEqual([
      expect.objectContaining({
        table: "interests",
        kind: "undeclared_person_column",
        detail: expect.stringContaining("reviewer_token"),
      }),
    ]);
    // Same for a `*_person_id` FK-style column.
    const fkInput = real();
    fkInput.columnsByTable = {
      ...fkInput.columnsByTable,
      notification_preferences: [
        ...(fkInput.columnsByTable.notification_preferences ?? []),
        "referrer_person_id",
      ],
    };
    expect(findErasureCoverageGaps(fkInput)).toEqual([
      expect.objectContaining({
        table: "notification_preferences",
        kind: "undeclared_person_column",
      }),
    ]);
  });

  it("fails when a classified table gains an undeclared email-type column", () => {
    // A new `invitee_email` column lands on `notification_preferences` without
    // a matching declaration — the email-type escape hatch must stay closed.
    const input = real();
    input.columnsByTable = {
      ...input.columnsByTable,
      notification_preferences: [
        ...(input.columnsByTable.notification_preferences ?? []),
        "invitee_email",
      ],
    };
    expect(findErasureCoverageGaps(input)).toEqual([
      expect.objectContaining({
        table: "notification_preferences",
        kind: "undeclared_person_column",
        detail: expect.stringContaining("invitee_email"),
      }),
    ]);
    // Same for a bare `email` column (no prefix).
    const bareInput = real();
    bareInput.columnsByTable = {
      ...bareInput.columnsByTable,
      interests: [...(bareInput.columnsByTable.interests ?? []), "email"],
    };
    expect(findErasureCoverageGaps(bareInput)).toEqual([
      expect.objectContaining({
        table: "interests",
        kind: "undeclared_person_column",
        detail: expect.stringContaining('"email"'),
      }),
    ]);
  });

  it("an undeclared email_verified column does NOT fail (the pattern anchors on the suffix)", () => {
    const input = real();
    input.columnsByTable = {
      ...input.columnsByTable,
      notification_preferences: [
        ...(input.columnsByTable.notification_preferences ?? []),
        "email_verified",
      ],
    };
    expect(findErasureCoverageGaps(input)).toEqual([]);
  });

  it("a declared column that does not exist fails (a rename must update the registry)", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      notification_preferences: {
        posture: "erased_cascade",
        personColumns: ["person_uuid"],
        erasureFks: [{ column: "person_uuid" }],
      },
    };
    const gaps = findErasureCoverageGaps(input);
    expect(gaps).toContainEqual(
      expect.objectContaining({
        table: "notification_preferences",
        kind: "unknown_declared_column",
      }),
    );
  });

  it("a declared CASCADE/SET NULL FK missing from the migrations fails", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      // consent_records has NO persons FK: claiming erased_cascade must fail
      // on both the FK grep and the survivor honesty.
      consent_records: {
        posture: "erased_cascade",
        personColumns: ["person_token"],
        erasureFks: [{ column: "person_token" }],
      },
    };
    expect(findErasureCoverageGaps(input)).toContainEqual(
      expect.objectContaining({ table: "consent_records", kind: "erasure_fk_not_in_migrations" }),
    );
  });

  it("a persons FK on an FK-postured table that is not a declared erasure edge fails", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      // material_requests has TWO persons FKs; declaring only one leaves the
      // other an undeclared edge — it must fail at the gate, not at erasure time.
      material_requests: {
        posture: "erased_cascade",
        account: "candidate",
        personColumns: ["person_id", "requested_by_person_id"],
        erasureFks: [{ column: "person_id" }],
      },
    };
    expect(findErasureCoverageGaps(input)).toEqual([
      expect.objectContaining({
        table: "material_requests",
        kind: "undeclared_persons_fk",
        detail: expect.stringContaining("requested_by_person_id"),
      }),
    ]);
  });

  it("a DROP CONSTRAINT later in the chain retires the edge — the derivation replays forward", () => {
    // The real chain drops candidacy_decision_records.decided_by (0196): the
    // edge its earlier ADD CONSTRAINT declared no longer counts as undeclared.
    expect(findErasureCoverageGaps(real())).toEqual([]);
    // Synthetic: dropping a DECLARED edge makes the declaration stale, by name.
    const input = real();
    const drifted = {
      ...input,
      migrationsSql: `${input.migrationsSql}\nALTER TABLE "material_requests" DROP CONSTRAINT "material_requests_requested_by_person_id_persons_id_fk";`,
    };
    expect(findErasureCoverageGaps(drifted)).toEqual([
      expect.objectContaining({
        table: "material_requests",
        kind: "erasure_fk_not_in_migrations",
        detail: expect.stringContaining("requested_by_person_id"),
      }),
    ]);
  });

  it("a DROP COLUMN of the edge's column and a DROP TABLE retire edges the same way", () => {
    const input = real();
    const columnDropped = {
      ...input,
      migrationsSql: `${input.migrationsSql}\nALTER TABLE "material_requests" DROP COLUMN "requested_by_person_id";`,
    };
    expect(findErasureCoverageGaps(columnDropped)).toEqual([
      expect.objectContaining({
        table: "material_requests",
        kind: "erasure_fk_not_in_migrations",
        detail: expect.stringContaining("requested_by_person_id"),
      }),
    ]);
    const tableDropped = {
      ...input,
      migrationsSql: `${input.migrationsSql}\nDROP TABLE "material_requests" CASCADE;`,
    };
    expect(findErasureCoverageGaps(tableDropped)).toEqual([
      expect.objectContaining({
        table: "material_requests",
        kind: "erasure_fk_not_in_migrations",
        detail: expect.stringContaining('"person_id"'),
      }),
      expect.objectContaining({
        table: "material_requests",
        kind: "erasure_fk_not_in_migrations",
        detail: expect.stringContaining("requested_by_person_id"),
      }),
    ]);
  });

  it("a survivor/no-person table with a persons FK in the migrations fails", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      // messages HAS a CASCADE persons FK: claiming survivor must fail.
      messages: { posture: "pseudonymous_survivor", personColumns: ["sender_person_id"] },
    };
    expect(findErasureCoverageGaps(input)).toContainEqual(
      expect.objectContaining({ table: "messages", kind: "unexpected_persons_fk" }),
    );
  });

  it("a transitive CASCADE must land on an erased_cascade table", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      // Break the chain: candidacies stops cascading → interview_slots'
      // transitive claim no longer reaches persons.
      candidacies: { posture: "pseudonymous_survivor", personColumns: ["person_id"] },
    };
    const gaps = findErasureCoverageGaps(input);
    expect(gaps).toContainEqual(
      expect.objectContaining({ table: "interview_slots", kind: "cascade_target_not_erased" }),
    );
    // …and candidacies' own persons FK betrays the survivor claim too.
    expect(gaps).toContainEqual(
      expect.objectContaining({ table: "candidacies", kind: "unexpected_persons_fk" }),
    );
  });

  it("posture/declaration mismatches fail (missing FKs, missing tokens, phantom columns)", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      thread_workstates: { posture: "erased_set_null", personColumns: ["assignee_person_id"] },
      availability_signals: { posture: "pseudonymous_survivor", personColumns: [] },
      threads: { posture: "no_person_data", personColumns: ["subject_ref"] },
    };
    const gaps = findErasureCoverageGaps(input);
    expect(gaps).toContainEqual(
      expect.objectContaining({
        table: "thread_workstates",
        kind: "missing_erasure_fk_declaration",
      }),
    );
    expect(gaps).toContainEqual(
      expect.objectContaining({
        table: "availability_signals",
        kind: "missing_person_columns",
      }),
    );
    expect(gaps).toContainEqual(
      expect.objectContaining({ table: "availability_signals", kind: "undeclared_person_column" }),
    );
    expect(gaps).toContainEqual(
      expect.objectContaining({ table: "threads", kind: "unexpected_person_columns" }),
    );
  });
});

function expectTwoPersonTableEdges() {
  const staffEdges = listAccountSweepEdges("staff");
  expect(staffEdges).toContainEqual({
    table: "evaluation_requests",
    column: "requester_person_id",
    action: "delete",
  });
  expect(staffEdges).toContainEqual({
    table: "evaluation_requests",
    column: "evaluator_person_id",
    action: "delete",
  });
}

describe("the account axis (ADR-0219)", () => {
  it("an erased table without an account fails; a survivor claiming one fails", () => {
    const input = real();
    const { account: _dropped, ...notificationPreferences } = input.classification
      .notification_preferences as ErasureClassificationWithAccount;
    input.classification = {
      ...input.classification,
      notification_preferences: notificationPreferences,
      consent_records: {
        posture: "pseudonymous_survivor",
        account: "candidate",
        personColumns: ["person_token"],
      },
    };
    const gaps = findErasureCoverageGaps(input);
    expect(gaps).toContainEqual(
      expect.objectContaining({ table: "notification_preferences", kind: "missing_account" }),
    );
    expect(gaps).toContainEqual(
      expect.objectContaining({ table: "consent_records", kind: "unexpected_account" }),
    );
  });

  it("a transitive CASCADE child must declare its parent's account", () => {
    const input = real();
    input.classification = {
      ...input.classification,
      // candidate_auth_passkeys rides candidate_auth_users (candidate); claiming the staff
      // side would let the child outlive the account it hangs off.
      candidate_auth_passkeys: {
        posture: "erased_cascade",
        account: "staff",
        personColumns: [],
        erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
      },
    };
    expect(findErasureCoverageGaps(input)).toEqual([
      expect.objectContaining({
        table: "candidate_auth_passkeys",
        kind: "account_mismatch",
        detail: expect.stringContaining('"candidate_auth_users"'),
      }),
    ]);
  });

  it("the candidate sweep is derived: direct CASCADE edges of candidate tables only", () => {
    const edges = listAccountSweepEdges("candidate");
    // A direct persons CASCADE on a candidate table is an edge — the login
    // identity included, and the schema-qualified restricted table.
    expect(edges).toContainEqual({
      table: "candidate_auth_users",
      column: "person_id",
      action: "delete",
    });
    expect(edges).toContainEqual({ table: "candidacies", column: "person_id", action: "delete" });
    expect(edges).toContainEqual({
      table: "restricted.protected_attributes",
      column: "person_id",
      action: "delete",
    });
    // A staff hand on a candidate row is SET NULL, not an edge: the person survives the close.
    expect(edges.filter((edge) => edge.column === "decided_by")).toEqual([]);
    expect(edges).toContainEqual({
      table: "match_declines",
      column: "person_id",
      action: "delete",
    });
    // Transitive children ride the database CASCADE — no edge of their own.
    expect(edges.map((edge) => edge.table)).not.toContain("interview_slots");
    expect(edges.map((edge) => edge.table)).not.toContain("candidate_auth_sessions");
    // Nothing from the other sides.
    for (const table of ["staff_auth_users", "org_memberships", "push_subscriptions", "messages"]) {
      expect(edges.map((edge) => edge.table)).not.toContain(table);
    }
    // A row that survives the candidate has its candidate reference cleared,
    // and only that one: the recorder on the same row is a staff hand.
    expect(edges).toContainEqual({ table: "agreements", column: "person_id", action: "set null" });
    expect(edges.filter((edge) => edge.column === "recorded_by_person_id")).toEqual([]);
    expect(listAccountSweepEdges("staff")).toContainEqual({
      table: "agreements",
      column: "recorded_by_person_id",
      action: "set null",
    });
    // The sweep-erased chunks have no FK to derive from — the caller's explicit verb.
    expect(edges.map((edge) => edge.table)).not.toContain("chunks");
    // Both axes of a two-person table are edges when both CASCADE (the staff sweep).
    expectTwoPersonTableEdges();
  });

  it("the classification's corrected seat, by name", () => {
    const candidate = listAccountSweepEdges("candidate").map((edge) => edge.table);
    const person = listAccountSweepEdges("person").map((edge) => edge.table);
    // The three dismissal ledgers record the candidate's own refusals and
    // close together.
    for (const table of [
      "suggestion_dismissals",
      "candidate_refusal_suggestion_dismissals",
      "frame_consultation_dismissals",
    ]) {
      expect(candidate, table).toContain(table);
      expect(person, table).not.toContain(table);
    }
  });
});

type ErasureClassificationWithAccount = ErasureClassificationInput & { account?: unknown };
type ErasureClassificationInput = ErasureCoverageInput["classification"][string];

describe("listSchemaTableColumns", () => {
  it("returns SQL column names per qualified table", () => {
    const columns = listSchemaTableColumns();
    expect(Object.keys(columns).sort()).toEqual(listSchemaTables());
    expect(columns.persons).toContain("subject_token");
    expect(columns["restricted.protected_attributes"]).toContain("person_id");
    expect(columns.thread_workstates).toContain("assignee_person_id");
  });
});

it("classifies external permission and the publication outbox as job-owned facts without personal data", () => {
  expect(PERSON_ERASURE_CLASSIFICATION.job_external_publications).toEqual({
    posture: "no_person_data",
    personColumns: [],
  });
  expect(PERSON_ERASURE_CLASSIFICATION.job_publication_outbox).toEqual({
    posture: "no_person_data",
    personColumns: [],
  });
  expect(PERSON_ERASURE_CLASSIFICATION.job_publication_deliveries).toEqual({
    posture: "no_person_data",
    personColumns: [],
  });
});

it("declares every indirect history identity reference", () => {
  expect(PERSON_ERASURE_CLASSIFICATION.job_external_publication_changes).toEqual({
    posture: "pseudonymous_survivor",
    personColumns: ["subject_token", "credential_id", "client_id"],
  });
});
