import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./testing/harness";

const DROPPED = [
  "impressions_organization_id_idx",
  "interests_organization_id_idx",
  "trusted_issuers_organization_id_idx",
  "contact_share_records_person_token_idx",
  "webhook_endpoints_job_id_idx",
  "webhook_deliveries_organization_id_idx",
  "messages_organization_id_idx",
  "agent_activity_events_organization_id_idx",
  "candidate_job_assessments_organization_id_idx",
  "job_fit_reports_organization_id_idx",
  "job_fit_reports_organization_person_id_idx",
  "match_rankings_organization_id_idx",
  "evaluation_requests_organization_id_idx",
  "evaluation_request_items_organization_id_idx",
  "interview_confirmations_organization_id_idx",
  "condition_compile_residues_person_id_idx",
  "organization_import_sources_organization_id_idx",
  "staff_auth_sso_providers_organization_id_idx",
  "occupation_labels_occupation_uri_idx",
  "occupation_labels_normalized_trgm_idx",
  "occupation_labels_uri_locale_kind_normalized_unique",
];

const CREATED: Record<string, string[]> = {
  match_rankings_person_id_idx: ["person_id"],
  match_rankings_job_id_idx: ["job_id"],
  candidate_job_assessments_person_id_idx: ["person_id"],
  candidate_job_assessments_job_id_idx: ["job_id"],
  job_fit_reports_person_id_idx: ["person_id"],
  job_fit_reports_job_id_idx: ["job_id"],
  evaluation_requests_evaluator_person_id_idx: ["evaluator_person_id"],
  evaluation_requests_requester_person_id_idx: ["requester_person_id"],
  evaluation_requests_job_id_idx: ["job_id"],
  evaluation_request_items_person_id_idx: ["person_id"],
  candidacy_decision_records_person_id_idx: ["person_id"],
  candidacy_decision_records_job_id_idx: ["job_id"],
  sms_spend_ledger_person_id_idx: ["person_id"],
  disclosure_events_person_token_idx: ["person_token"],
};

/** The partial-UNIQUE prefixes (kept: the partial holds only its predicate's rows) and the whole-table-drop residue. */
const KEPT = [
  "candidacies_organization_id_idx",
  "interview_slots_organization_id_idx",
  "employments_organization_id_idx",
];

let scratch: TestDb;
let pool: Pool;
beforeAll(async () => {
  scratch = await createTestDb();
  pool = scratch.pool;
});
afterAll(() => scratch.drop());

async function presentIndexes(names: string[]): Promise<string[]> {
  const result = await pool.query(
    `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND indexname = ANY($1::text[]) ORDER BY indexname`,
    [names],
  );
  return result.rows.map((row) => row.indexname as string);
}

async function indexColumns(indexName: string): Promise<string[]> {
  const result = await pool.query(
    `SELECT a.attname AS column_name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE c.relname = $1
      ORDER BY k.ord`,
    [indexName],
  );
  return result.rows.map((row) => row.column_name as string);
}

/** Child indexes of `impressions`' partitions whose sole column is organization_id. */
async function impressionsChildOrganizationIndexCount(): Promise<number> {
  const result = await pool.query(
    `SELECT count(*)::int AS n
       FROM pg_inherits t
       JOIN pg_index ix ON ix.indrelid = t.inhrelid
       JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ix.indkey[0]
      WHERE t.inhparent = 'public.impressions'::regclass
        AND ix.indnkeyatts = 1 AND a.attname = 'organization_id'`,
  );
  return result.rows[0].n as number;
}

describe("the initial indexes", () => {
  it("omits redundant prefixes including on partition children and keeps the delete paths", async () => {
    const partitions = await pool.query(
      "SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'public.impressions'::regclass",
    );
    expect(partitions.rows[0].n).toBeGreaterThan(0);
    expect(await presentIndexes(DROPPED)).toEqual([]);
    expect(await impressionsChildOrganizationIndexCount()).toBe(0);
    expect(await presentIndexes(Object.keys(CREATED))).toEqual(Object.keys(CREATED).sort());
    for (const [indexName, columns] of Object.entries(CREATED)) {
      expect(await indexColumns(indexName), indexName).toEqual(columns);
    }
    expect(await presentIndexes(KEPT)).toEqual([...KEPT].sort());
    const definitions = await pool.query(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
      [Object.keys(CREATED)],
    );
    for (const row of definitions.rows as Array<{ indexname: string; indexdef: string }>) {
      expect(row.indexdef, row.indexname).toMatch(/USING btree \([a-z_]+\)$/);
    }
  }, 180_000);
});
