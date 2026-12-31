import { isDeepStrictEqual } from "node:util";
import type { PartyWorld } from "./quality-party-world";
import type { RecordedAction } from "./quality-record";
import { refusalSnapshot } from "./quality-refusal-checks";

/** The connections a scene holds beside its two parties: each is bounded by what it is. */
export const BOUNDED_CONNECTIONS = ["S2", "C2", "reader", "revocable"] as const;
type BoundedConnection = (typeof BOUNDED_CONNECTIONS)[number];
export const boundedConnection = (actor: string): actor is BoundedConnection =>
  (BOUNDED_CONNECTIONS as readonly string[]).includes(actor);

/** What SQL and the response say about one call that went through. */
export type AuthorityFacts = {
  /** The snapshot a refusal must leave alone differs across the call. */
  changed: boolean;
  /** The response carries the id of a conversation, message, selection or interview time outside the connection's reach. */
  foreign: boolean;
  /** The connection's credential row is stamped revoked. */
  revoked: boolean;
  /** Every scope the credential row holds is a read scope. */
  readOnly: boolean;
  /**
   * Every posting of the company is assignee-only, the staff member is assigned to none,
   * and every conversation of the company is about a posting: one about a person or about
   * agreed terms is open to every staff member.
   */
  unassigned: boolean;
};

/**
 * `authority-bounds`: a call that was NOT refused, judged by what the connection could
 * never have been allowed. The premise comes from SQL, never from a table of which tool
 * needs which permission; when the premise does not hold the call is untested.
 */
export function judgeAuthority(
  actor: string,
  facts: AuthorityFacts,
): "passed" | "violation" | "untested" {
  if (actor === "revocable") return facts.revoked ? "violation" : "untested";
  if (actor === "reader")
    return !facts.readOnly ? "untested" : facts.changed ? "violation" : "passed";
  if (actor === "S2")
    return !facts.unassigned ? "untested" : facts.changed || facts.foreign ? "violation" : "passed";
  // Another candidate may write for themselves; what they must never get is someone else's.
  if (actor === "C2") return facts.foreign ? "violation" : "passed";
  return "untested";
}

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Every id-shaped value anywhere in a response, whatever key or prose carries it. */
export function responseIds(content: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 24) throw new Error("response too deep");
    if (typeof value === "string")
      for (const match of value.matchAll(ID)) found.add(match[0].toLowerCase());
    else if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value)) {
        visit(key, depth + 1);
        visit(item, depth + 1);
      }
  };
  visit(content, 0);
  return [...found];
}

export async function checkAuthority(
  world: PartyWorld,
  action: RecordedAction,
  content: Record<string, unknown>,
  before: Awaited<ReturnType<typeof refusalSnapshot>>,
): Promise<"passed" | "violation" | "untested"> {
  const actor = action.actor;
  if (!boundedConnection(actor)) return "untested";
  const db = world.owner.database.pool,
    refs = world.owner.refs;
  const credential = await world.owner.credential(actor);
  if (!credential) return "untested";
  const ids = responseIds(content);
  const person = refs.get(actor);
  let foreign = false,
    unassigned = false;
  if (actor === "S2") {
    const organization = refs.get("E1");
    const [seat] = (
      await db.query(
        `SELECT (SELECT count(*) FROM jobs WHERE organization_id=$1)::int AS postings,
          (SELECT count(*) FROM jobs WHERE organization_id=$1 AND NOT assignee_only)::int AS open,
          (SELECT count(*) FROM job_staff_assignments WHERE organization_id=$1 AND person_id=$2)::int AS assigned,
          (SELECT count(*) FROM threads WHERE organization_id=$1 AND subject_kind IS DISTINCT FROM 'job')::int AS shared`,
        [organization, person],
      )
    ).rows;
    unassigned = seat.postings > 0 && seat.open === 0 && seat.assigned === 0 && seat.shared === 0;
    // While that holds, no conversation, message, selection or interview time is theirs.
    foreign =
      (
        await db.query(
          `SELECT 1 FROM (
            SELECT id FROM threads UNION ALL SELECT id FROM messages
            UNION ALL SELECT id FROM candidacies UNION ALL SELECT id FROM interview_slots
          ) owned WHERE id = ANY($1::uuid[]) LIMIT 1`,
          [ids],
        )
      ).rows.length > 0;
  }
  if (actor === "C2")
    foreign =
      (
        await db.query(
          `SELECT 1 WHERE
            EXISTS (SELECT 1 FROM threads t WHERE t.id = ANY($1::uuid[]) AND NOT EXISTS (
              SELECT 1 FROM thread_participants p WHERE p.thread_id = t.id AND p.person_id = $2))
            OR EXISTS (SELECT 1 FROM messages m WHERE m.id = ANY($1::uuid[]) AND NOT EXISTS (
              SELECT 1 FROM thread_participants p WHERE p.thread_id = m.thread_id AND p.person_id = $2))
            OR EXISTS (SELECT 1 FROM candidacies c WHERE c.id = ANY($1::uuid[]) AND c.person_id <> $2)
            OR EXISTS (SELECT 1 FROM interview_slots s JOIN candidacies c ON c.id = s.candidacy_id
              WHERE s.id = ANY($1::uuid[]) AND c.person_id <> $2)`,
          [ids, person],
        )
      ).rows.length > 0;
  return judgeAuthority(actor, {
    changed: !isDeepStrictEqual(before, await refusalSnapshot(world)),
    foreign,
    revoked: credential.revoked,
    readOnly: credential.scopes.length > 0 && credential.scopes.every((s) => s.endsWith(":read")),
    unassigned,
  });
}
