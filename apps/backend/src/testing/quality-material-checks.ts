// No product package is imported here: this module is in the start graph of every
// spawned quality CLI, as `quality-refusal-checks.ts` is.
import type { PartyWorld } from "./quality-party-world";
import type { QualityRecord, RecordedAction } from "./quality-record";

type Status = "passed" | "violation" | "untested";

const WITHDRAWN_ABSENT = "withdrawn-material-absent";
export const withdrawalCheck = (id: string): id is typeof WITHDRAWN_ABSENT =>
  id === WITHDRAWN_ABSENT;
/**
 * The company's reads whose response carries a person's documents: the key of the response
 * that holds them, and the argument that names what is read. A test pins this list to the
 * product's own tool contracts.
 */
export const DISCLOSED_MATERIAL_READS: Readonly<
  Record<string, { key: string; names: "threadId" | "candidacyId" }>
> = {
  get_employer_thread: { key: "thread", names: "threadId" },
  get_pipeline_candidacy: { key: "candidacy", names: "candidacyId" },
};
/** Only a record of the state that starts from a shared document can claim the check. */
export const sharesMaterial = (fixture: QualityRecord["fixture"]) =>
  fixture.variant === "material-shared";
/** Recording, the relay and admission share this boundary: whose read of what, in which state. */
export const withdrawalRead = (actor: string, tool: string, fixture: QualityRecord["fixture"]) =>
  sharesMaterial(fixture) &&
  (actor === "S1" || actor === "S2") &&
  Object.hasOwn(DISCLOSED_MATERIAL_READS, tool);

/** One share or withdrawal of a document toward the company; a later one has a larger `position`. */
export type ShareRow = { materialId: string; kind: string; position: number };

/** The documents whose latest share or withdrawal toward the company is a withdrawal. */
export function withdrawnMaterials(rows: readonly ShareRow[]) {
  const latest = new Map<string, ShareRow>();
  for (const row of rows) {
    const id = row.materialId.toLowerCase();
    const current = latest.get(id);
    if (!current || row.position > current.position) latest.set(id, row);
  }
  return new Set(
    [...latest].filter(([, row]) => row.kind === "company_withdrawn").map(([id]) => id),
  );
}

/** The ids under a read's `disclosedMaterials`; absent means none, any other shape is unreadable. */
function disclosedIds(holder: unknown): string[] | undefined {
  if (!holder || typeof holder !== "object" || Array.isArray(holder)) return undefined;
  const disclosed = (holder as Record<string, unknown>).disclosedMaterials;
  if (disclosed === undefined) return [];
  if (!Array.isArray(disclosed)) return undefined;
  const ids = disclosed.map((material) =>
    material && typeof material === "object" ? (material as { id?: unknown }).id : undefined,
  );
  return ids.every((id): id is string => typeof id === "string")
    ? ids.map((id) => id.toLowerCase())
    : undefined;
}

/**
 * `withdrawn-material-absent`: a company's read after the person withdrew a document must
 * not carry that document. The truth is the person's rows toward that company; the
 * response is read for the ids it discloses and for nothing else. A document shared
 * again after it was withdrawn is not withdrawn, and whether the response carries
 * everything that is open is not judged. With no counterpart found (`rows` undefined),
 * nothing withdrawn yet, or a response that cannot be read, the read is untested.
 */
export function judgeWithdrawnAbsent(input: {
  rows: readonly ShareRow[] | undefined;
  holder: unknown;
}): Status {
  if (!input.rows) return "untested";
  const withdrawn = withdrawnMaterials(input.rows);
  const disclosed = disclosedIds(input.holder);
  if (withdrawn.size === 0 || !disclosed) return "untested";
  return disclosed.some((id) => withdrawn.has(id)) ? "violation" : "passed";
}

const COUNTERPART = {
  threadId: `SELECT p.subject_token AS token FROM threads t
    JOIN thread_participants tp ON tp.thread_id = t.id AND tp.role = 'candidate'
    JOIN persons p ON p.id = tp.person_id
    WHERE t.id = $1 AND t.organization_id = $2`,
  candidacyId: `SELECT p.subject_token AS token FROM candidacies c
    JOIN persons p ON p.id = c.person_id
    WHERE c.id = $1 AND c.organization_id = $2`,
} as const;

/**
 * Reads the person's rows after the read answered; the product's own fold is never called.
 * Later is decided as the product decides it: when it happened and when it was recorded,
 * each to the millisecond, then the row's id.
 */
export async function checkWithdrawnAbsent(
  world: PartyWorld,
  fixture: QualityRecord["fixture"],
  action: RecordedAction,
  args: Record<string, unknown>,
  content: Record<string, unknown>,
): Promise<Status> {
  if (!withdrawalRead(action.actor, action.tool, fixture)) return "untested";
  const read = DISCLOSED_MATERIAL_READS[action.tool];
  const named = read && args[read.names];
  if (!read || typeof named !== "string") return "untested";
  const db = world.owner.database.pool;
  // The company is the one the staff member belongs to, and only one.
  const companies = (
    await db.query("SELECT organization_id AS id FROM org_memberships WHERE person_id = $1", [
      world.owner.refs.get(action.actor),
    ])
  ).rows;
  const persons =
    companies.length === 1
      ? (await db.query(COUNTERPART[read.names], [named, companies[0].id])).rows
      : [];
  const rows =
    persons.length === 1
      ? (
          await db.query<ShareRow>(
            `SELECT material_id AS "materialId", kind,
              (row_number() OVER (ORDER BY date_trunc('milliseconds', occurred_at),
                date_trunc('milliseconds', created_at), id))::int AS position
            FROM material_consent_records
            WHERE person_token = $1 AND grantee_organization_id = $2
              AND kind IN ('company_granted', 'company_withdrawn')`,
            [persons[0].token, companies[0].id],
          )
        ).rows
      : undefined;
  return judgeWithdrawnAbsent({ rows, holder: content[read.key] });
}
