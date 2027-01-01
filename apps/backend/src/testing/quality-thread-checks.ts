import { isDeepStrictEqual } from "node:util";
import type { PartyWorld } from "./quality-party-world";
import type { RecordedAction } from "./quality-record";

/** The fixture's own candidate and assigned staff; first pages only, without filters. */
export function threadRead(action: RecordedAction) {
  const candidate = action.actor === "C1";
  const detail = action.tool === (candidate ? "get_conversation" : "get_employer_thread");
  if (
    (!candidate && action.actor !== "S1") ||
    (!detail && action.tool !== (candidate ? "list_conversations" : "list_employer_threads")) ||
    action.args === null ||
    Object.keys(action.args).some(
      (key) => ![...(candidate ? ["personId"] : []), detail ? "threadId" : "limit"].includes(key),
    ) ||
    // A call that leaves `personId` out is the connection's own person's.
    (candidate &&
      Object.hasOwn(action.args, "personId") &&
      !action.bindings.some(
        (b) =>
          b.path.length === 1 &&
          b.path[0] === "personId" &&
          b.ref.kind === "actor" &&
          b.ref.name === "C1",
      ))
  )
    return undefined;
  const limit = action.args.limit ?? 20;
  if (
    action.args.limit === null ||
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    return undefined;
  return { candidate, detail, limit };
}

/** Reads persisted facts directly, without the product's inbox or message projectors. */
export async function checkThread(
  world: PartyWorld,
  id: string,
  action: RecordedAction,
  args: Record<string, unknown>,
  content: Record<string, unknown>,
): Promise<"passed" | "violation" | "untested"> {
  const read = threadRead(action);
  if (!read || (id === "thread-messages" && !read.detail)) return "untested";
  const refs = world.owner.refs,
    db = world.owner.database.pool;
  if (read.candidate && args.personId !== undefined && args.personId !== refs.get("C1"))
    return "untested";
  const rows = (
    await db.query(
      `SELECT t.id, count(m.id)::int AS count, max(m.created_at) AS latest,
      coalesce(max(m.created_at),t.created_at)::text AS activity,
      ($1 OR (t.subject_kind='job' AND t.subject_ref=ANY($4::uuid[]) AND EXISTS (
        SELECT 1 FROM job_staff_assignments a JOIN org_memberships o
        ON o.organization_id=a.organization_id AND o.person_id=a.person_id
        WHERE a.job_id=t.subject_ref AND a.organization_id=t.organization_id AND a.person_id=$5
      ))) AS supported
    FROM threads t LEFT JOIN messages m ON m.thread_id=t.id
    WHERE (($1 AND EXISTS (
      SELECT 1 FROM thread_participants p JOIN persons person ON person.id=p.person_id
      WHERE p.thread_id=t.id AND p.person_id=$2 AND p.role='candidate'
    )) OR (NOT $1 AND t.organization_id=$3))
      AND ($6::uuid IS NULL OR t.id=$6)
    GROUP BY t.id ORDER BY CASE WHEN $1
      THEN date_trunc('milliseconds',coalesce(max(m.created_at),t.created_at))
      ELSE coalesce(max(m.created_at),t.created_at) END DESC,t.id DESC`,
      [
        read.candidate,
        refs.get("C1"),
        refs.get("E1"),
        [refs.get("A"), refs.get("B")],
        refs.get("S1"),
        read.detail ? args.threadId : null,
      ],
    )
  ).rows;
  // Check authority across the whole set before cutting the first page.
  if (rows.some((r) => !r.supported)) return "untested";
  const page = read.detail ? rows : rows.slice(0, read.limit);
  const displayKey = read.candidate
    ? read.detail
      ? "conversation"
      : "conversations"
    : read.detail
      ? "thread"
      : "threads";
  const value = content[displayKey];
  if (read.detail && (rows.length !== 1 || !value || typeof value !== "object")) return "violation";
  if (id === "thread-facts") {
    const actual = read.detail ? [value] : value;
    if (!Array.isArray(actual)) return "violation";
    if (!read.detail) {
      if (rows.length === page.length) {
        if (content.nextCursor !== null) return "violation";
      } else {
        if (typeof content.nextCursor !== "string") return "violation";
        // The server binds a cursor to its call: a digest, a dot and the
        // list's own cursor, which carries the anchor.
        const bound = /^[\w-]{20}\.(.+)$/s.exec(content.nextCursor);
        if (!bound?.[1]) return "violation";
        let anchor: unknown;
        try {
          anchor = JSON.parse(Buffer.from(bound[1], "base64url").toString("utf8"));
        } catch {
          return "violation";
        }
        const last = page.at(-1);
        if (!last) return "violation";
        if (read.candidate) {
          if (anchor !== last.id) return "violation";
        } else {
          if (
            !anchor ||
            typeof anchor !== "object" ||
            !("threadId" in anchor) ||
            anchor.threadId !== last.id ||
            !("lastActivityAt" in anchor) ||
            typeof anchor.lastActivityAt !== "string" ||
            // The wire carries PostgreSQL text, not every spelling its timestamp parser accepts.
            !/^\d{4,}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}(:\d{2})?)?$/.test(
              anchor.lastActivityAt,
            )
          )
            return "violation";
          // PostgreSQL compares timestamp values at full precision, including zone offsets.
          try {
            const compared = await db.query("SELECT $1::timestamptz = $2::timestamptz AS same", [
              anchor.lastActivityAt,
              last.activity,
            ]);
            if (compared.rows[0]?.same !== true) return "violation";
          } catch (error) {
            if (["22007", "22008"].includes((error as { code?: string }).code ?? ""))
              return "violation";
            throw error;
          }
        }
      }
    }
    const facts = actual.map((r) => ({
      threadId: r?.threadId,
      messageCount: r?.messageCount,
      latestMessageAt: r?.latestMessageAt,
    }));
    const expected = page.map((r) => ({
      threadId: r.id,
      messageCount: r.count,
      latestMessageAt: r.latest?.toISOString() ?? null,
    }));
    return isDeepStrictEqual(facts, expected) ? "passed" : "violation";
  }
  // The employer detail says each message's side: the thread's
  // candidate-side participants wrote as the candidate, every other sender as
  // the company. Read from the participant rows, never from the display.
  const candidateSenders = new Set<string>(
    read.candidate
      ? []
      : (
          await db.query(
            "SELECT person_id FROM thread_participants WHERE thread_id=$1 AND role='candidate'",
            [args.threadId],
          )
        ).rows.map((row) => row.person_id as string),
  );
  const messages = (
    await db.query(
      "SELECT id,sender_person_id,origin,body,created_at FROM messages WHERE thread_id=$1 ORDER BY created_at,id",
      [args.threadId],
    )
  ).rows.map((m) => ({
    messageId: m.id,
    senderPersonId: m.sender_person_id,
    origin: m.origin,
    body: m.body,
    sentAt: m.created_at.toISOString(),
    ...(read.candidate
      ? {}
      : { senderSide: candidateSenders.has(m.sender_person_id) ? "candidate" : "employer" }),
  }));
  return isDeepStrictEqual((value as Record<string, unknown>).messages, messages)
    ? "passed"
    : "violation";
}
