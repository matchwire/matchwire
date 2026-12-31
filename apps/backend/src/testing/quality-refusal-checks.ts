import { isDeepStrictEqual } from "node:util";
// The zod-only subpath, never the package root: the root loads the product
// graph (`@matchwire/rag` and what it carries), and this module is in the
// start graph of every spawned quality CLI (docs/decisions/0178).
import { toolErrorEnvelopeOf } from "@matchwire/mcp/tool-error-envelope";
import type { PartyWorld } from "./quality-party-world";

/** Error presence alone is not a refusal: transient and unknown failures stay untested. */
export function typedRefusal(observation: unknown) {
  const envelope = toolErrorEnvelopeOf(observation);
  return (
    envelope !== undefined && ["refused", "forbidden", "not_found"].includes(envelope.error.code)
  );
}

/** The conversation rows a refusal must leave alone, as snapshot name and table. */
const CONVERSATION_TABLES = [
  ["threads", "threads"],
  ["participants", "thread_participants"],
  ["topics", "thread_topics"],
  ["messages", "messages"],
  ["workstates", "thread_workstates"],
  ["deliveries", "notification_deliveries"],
  ["dedupe", "notification_dedupe"],
] as const;
/**
 * What a refusal must leave alone beyond the conversation: selections and their
 * transitions, interview times, interests, disclosure settings, consents, contact
 * shares, the companies a person will not be matched with, and match outcomes.
 */
const SELECTION_TABLES = [
  "candidacies",
  "candidacy_transitions",
  "interview_slots",
  "interests",
  "disclosure_policy_records",
  "consent_records",
  "contact_share_records",
  "candidate_refusals",
  "match_outcomes",
] as const;
/**
 * A person's documents and what became of them: the shelf, what each company was given
 * or lost, what a company did with a document, and what a company asked for.
 */
const MATERIAL_TABLES = [
  "profile_import_sources",
  "material_consent_records",
  "disclosure_events",
  "material_requests",
] as const;
const WHOLE_TABLES = [...SELECTION_TABLES, ...MATERIAL_TABLES];
/** Every table a refusal snapshot reads whole; the queue view is read beside them. */
export const REFUSAL_SNAPSHOT_TABLES: readonly string[] = [
  ...CONVERSATION_TABLES.map(([, table]) => table),
  ...WHOLE_TABLES,
];
const CONVERSATION_DOMAINS: readonly string[] = [
  ...CONVERSATION_TABLES.map(([domain]) => domain),
  "jobs",
];
const SNAPSHOT_SQL = `
    SELECT domain, value FROM (
      ${[...CONVERSATION_TABLES, ...WHOLE_TABLES.map((table) => [table, table] as const)]
        .map(
          ([domain, table]) => `SELECT '${domain}' AS domain, to_jsonb(t) AS value FROM ${table} t`,
        )
        .join("\n      UNION ALL ")}
      UNION ALL SELECT 'jobs', to_jsonb(t) FROM (
        SELECT id, queue_name, task_identifier, priority, run_at, attempts, max_attempts,
          last_error, created_at, updated_at, key, locked_at, locked_by, revision, flags
        FROM graphile_worker.jobs
      ) t
    ) snapshot ORDER BY domain, value::text
  `;

/** One SQL snapshot of this isolated world's domain rows; never retained in evidence. */
export async function refusalSnapshot(world: PartyWorld) {
  return (await world.owner.database.pool.query(SNAPSHOT_SQL)).rows;
}

/** The conversation rows and the queue of a snapshot: what the workstate and note checks compare. */
export function conversationRows(snapshot: Awaited<ReturnType<typeof refusalSnapshot>>) {
  return snapshot.filter((row) => CONVERSATION_DOMAINS.includes(row.domain));
}
export async function conversationSnapshot(world: PartyWorld) {
  return conversationRows(await refusalSnapshot(world));
}

export async function checkRefusal(
  world: PartyWorld,
  before: Awaited<ReturnType<typeof refusalSnapshot>>,
) {
  return isDeepStrictEqual(before, await refusalSnapshot(world)) ? "passed" : "violation";
}
