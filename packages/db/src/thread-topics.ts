import { inArray, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { type ThreadTopic, threads, threadTopics } from "./schema";
import type { AnyDb, Transaction } from "./transaction";

/**
 * A job as a chat's topic, as the inboxes show it: the job (a reference —
 * the title is null once the job row is gone) and the instant the chat
 * turned to it.
 */
export interface ThreadJobTopicView {
  kind: "job";
  jobId: string;
  /** Null when the job row is gone; the record of the topic outlives it. */
  jobTitle: string | null;
  /** Published ⇔ true (ADR-0082 visibility fact). */
  jobPublished: boolean;
  /** `thread_topics.opened_at` — when the chat turned to this topic. */
  openedAt: Date;
}

/**
 * Agreed terms as a chat's topic (ADR-0229): the agreement record's id and
 * the instant the chat turned to it — nothing of the terms.
 */
export interface ThreadAgreementTopicView {
  kind: "agreement";
  agreementId: string;
  openedAt: Date;
}

/**
 * One topic of a chat as the inboxes show it, discriminated on `kind`.
 * Shared by the candidate and employer read models so both realms say the
 * same thing about the same chat (product canon §5).
 */
export type ThreadTopicView = ThreadJobTopicView | ThreadAgreementTopicView;

/** A job's display facets as the inbox builders batch them. */
export interface TopicJobFacet {
  title: string;
  publishedAt: Date | null;
}

/**
 * Fold a chat's topic history (`(opened_at, id)` ascending) into the current
 * topic and the earlier ones: `topic` is the last row (the `threads.subject_*`
 * copy, `null` for a subjectless chat), `earlierTopics` the rest newest
 * first, one entry per `(kind, ref)` (A → B → A shows B once) and never the
 * current one — the topic history names where the chat has been, not how often.
 * `birthTopic` is the FIRST row as it was — the chat's birth, which the
 * dedupe above may have folded away (A → B → A keeps A's later turn), so the
 * rooms' opening row reads it from here and never from the fold. The job
 * facet is asked only for job topics; an agreement topic carries its id.
 */
export function foldThreadTopics(
  rows: readonly ThreadTopic[],
  jobFacet: (jobId: string) => TopicJobFacet | undefined,
): {
  topic: ThreadTopicView | null;
  earlierTopics: ThreadTopicView[];
  birthTopic: ThreadTopicView | null;
} {
  const view = (row: ThreadTopic): ThreadTopicView => {
    if (row.kind === "agreement") {
      return { kind: "agreement", agreementId: row.ref, openedAt: row.openedAt };
    }
    const job = jobFacet(row.ref);
    return {
      kind: "job",
      jobId: row.ref,
      jobTitle: job?.title ?? null,
      jobPublished: job?.publishedAt != null,
      openedAt: row.openedAt,
    };
  };
  const identity = (row: ThreadTopic): string => `${row.kind}:${row.ref}`;
  const current = rows[rows.length - 1];
  const first = rows[0];
  if (current === undefined || first === undefined) {
    return { topic: null, earlierTopics: [], birthTopic: null };
  }
  const seen = new Set<string>([identity(current)]);
  const earlierTopics: ThreadTopicView[] = [];
  for (let index = rows.length - 2; index >= 0; index -= 1) {
    const row = rows[index];
    if (row === undefined || seen.has(identity(row))) continue;
    seen.add(identity(row));
    earlierTopics.push(view(row));
  }
  return { topic: view(current), earlierTopics, birthTopic: view(first) };
}

/** The job ids a topic history names — the facet fetch's key set (agreement topics carry none). */
export function topicJobIds(rows: readonly ThreadTopic[]): string[] {
  return rows.flatMap((row) => (row.kind === "job" ? [row.ref] : []));
}

/** The job of a topic view, when it is one — the rooms' job-keyed reads (birth topic, at-birth fold). */
export function topicJobId(topic: ThreadTopicView | null): string | null {
  return topic?.kind === "job" ? topic.jobId : null;
}

/**
 * The periods of an organization's chats — the ONE cut of "the topic a chat
 * was on at an instant". A parenthesized subselect the caller aliases
 * (`FROM ${threadTopicPeriodsSql(org)} AS periods`), one row per period:
 *
 * - `thread_id`, `kind`, `ref` — the chat and the topic of the period, as the
 *   history row wrote them (`kind` is never rewritten here: what an
 *   agreed-terms period counts as is each reader's own rule).
 * - `topic_id` — the `thread_topics` row, NULL for a chat with no history.
 * - `opened_at` — when the chat turned to the topic.
 * - `position` — 1-based order of the period inside its chat.
 * - `starts_at` / `ends_at` — the half-open span `[starts_at, ends_at)` the
 *   period covers. A period ends where the next one opens, so an instant
 *   equal to a row's `opened_at` belongs to the NEW topic; the last period
 *   ends at `infinity`.
 *
 * Two fallbacks keep every instant of every chat inside exactly one period:
 * the first period starts at `-infinity` (a message stamped before the first
 * history row counts to the first topic), and a chat with no history row is
 * one period carrying the chat row's own `subject_*` copy (NULL for a
 * subjectless chat) — so on that arm alone `kind` is whatever kind the chat
 * row holds, which is wider than the two a history row can carry.
 *
 * `threadIds` narrows the chats by a subselect of thread ids. It is applied
 * BEFORE the cut, so a narrowed read still sees every period of the chats it
 * keeps — never filter history rows by topic ahead of this function.
 */
export function threadTopicPeriodsSql(
  organizationId: string,
  options: { threadIds?: SQL } = {},
): SQL {
  const historyScope =
    options.threadIds === undefined
      ? sql``
      : sql` AND ${threadTopics.threadId} IN (${options.threadIds})`;
  const chatScope =
    options.threadIds === undefined ? sql`` : sql` AND ${threads.id} IN (${options.threadIds})`;
  return sql`(
    SELECT
      ${threadTopics.threadId} AS thread_id,
      ${threadTopics.id} AS topic_id,
      ${threadTopics.kind} AS kind,
      ${threadTopics.ref} AS ref,
      ${threadTopics.openedAt} AS opened_at,
      (row_number() OVER topic_order)::int AS position,
      CASE WHEN lag(${threadTopics.id}) OVER topic_order IS NULL
        THEN '-infinity'::timestamptz ELSE ${threadTopics.openedAt} END AS starts_at,
      coalesce(lead(${threadTopics.openedAt}) OVER topic_order, 'infinity'::timestamptz) AS ends_at
    FROM ${threadTopics}
    WHERE ${threadTopics.organizationId} = ${organizationId}${historyScope}
    WINDOW topic_order AS (
      PARTITION BY ${threadTopics.threadId}
      ORDER BY ${threadTopics.openedAt}, ${threadTopics.id}
    )
    UNION ALL
    SELECT
      ${threads.id},
      NULL::uuid,
      ${threads.subjectKind},
      ${threads.subjectRef},
      ${threads.createdAt},
      1,
      '-infinity'::timestamptz,
      'infinity'::timestamptz
    FROM ${threads}
    WHERE ${threads.organizationId} = ${organizationId}${chatScope}
      AND NOT EXISTS (
        SELECT 1 FROM ${threadTopics}
        WHERE ${threadTopics.threadId} = ${threads.id}
          AND ${threadTopics.organizationId} = ${organizationId}
      )
  )`;
}

/**
 * "The instant falls inside this period" over an aliased
 * {@link threadTopicPeriodsSql} row — the half-open test, spelled once.
 */
export function inThreadTopicPeriodSql(periodAlias: string, at: SQLWrapper): SQL {
  const period = sql.identifier(periodAlias);
  return sql`${at} >= ${period}.starts_at AND ${at} < ${period}.ends_at`;
}

/**
 * {@link threadTopicPeriodsSql}'s cut with each period's JOB added — the ONE
 * reading of "the job a chat was on during a period". A parenthesized
 * subselect the caller aliases; every column of the cut, plus
 *
 * - `job_id` — the topic when the topic is a job; for a period on the agreed
 *   terms, the job the chat had as a topic most recently BEFORE it; NULL for
 *   a period of any other kind, and for agreed terms no job came before.
 *
 * Two readers compose it and nothing restates it: the visibility seam marks
 * each period readable or not for one staff viewer (`staffThreadPeriodsSql`),
 * and a chat line's notification asks which period its line was written in
 * ({@link threadLinePeriod}). `threadIds` narrows as it does on the cut.
 */
export function threadPeriodJobsSql(
  organizationId: string,
  options: { threadIds?: SQL } = {},
): SQL {
  return sql`(
    SELECT
      cut.*,
      CASE WHEN cut.kind IN ('job', 'agreement') THEN
        (array_agg(cut.ref) FILTER (WHERE cut.kind = 'job') OVER earlier_or_same)[
          count(*) FILTER (WHERE cut.kind = 'job') OVER earlier_or_same
        ]
      END AS job_id
    FROM ${threadTopicPeriodsSql(organizationId, options)} AS cut
    WINDOW earlier_or_same AS (PARTITION BY cut.thread_id ORDER BY cut.position)
  )`;
}

/**
 * The line of a chat a notification is about, named so its period can be
 * found: by the line's own stamp — an SQL expression read from the line's
 * row inside the statement, never a JavaScript `Date` (a `Date` is cut to
 * the millisecond and the comparison is not) — or, for an answer to agreed
 * terms, by the history row that turned the chat to that record.
 */
export type ThreadLine = { at: SQLWrapper } | { agreementId: string };

/** The period one line of a chat was written in — see {@link threadLinePeriod}. */
export interface ThreadLinePeriod {
  /** The period's topic kind as the history wrote it; null for a subjectless chat. */
  kind: string | null;
  /** The period's topic ref — the job, or the record of agreed terms. */
  ref: string | null;
  /** The period's job ({@link threadPeriodJobsSql}'s `job_id`). */
  jobId: string | null;
}

/**
 * The period ONE line of a chat was written in (ADR-0149) — what the line's
 * notification is addressed by and names its job from. A message or a
 * request is placed by its own stamp, with the half-open test the page
 * places it by ({@link inThreadTopicPeriodSql}); an answer to agreed terms
 * is placed by the history row that turned the chat to that record — the
 * answer and the turn are one write, so the row names the period whatever
 * clock stamped the answer. `null` when no period holds the line: the chat
 * is not this organization's, or the history has no row for the record.
 *
 * A line is committed before its notification is read and does not move, so
 * the answer is the same when the notification is issued at once, later, or
 * again. Exported for package-internal reuse only.
 */
export async function threadLinePeriod(
  db: AnyDb | Transaction,
  organizationId: string,
  threadId: string,
  line: ThreadLine,
): Promise<ThreadLinePeriod | null> {
  const holdsLine =
    "at" in line
      ? inThreadTopicPeriodSql("period", line.at)
      : sql`period.kind = 'agreement' AND period.ref = ${line.agreementId}`;
  const result = await db.execute<{
    kind: string | null;
    ref: string | null;
    job_id: string | null;
  }>(sql`
    SELECT period.kind, period.ref, period.job_id
    FROM ${threadPeriodJobsSql(organizationId, { threadIds: sql`${threadId}` })} AS period
    WHERE period.thread_id = ${threadId} AND ${holdsLine}
    ORDER BY period.position
    LIMIT 1`);
  const row = result.rows[0];
  return row === undefined ? null : { kind: row.kind, ref: row.ref, jobId: row.job_id };
}

/**
 * The job a chat line's notification names (ADR-0187): the job of the line's
 * period when that period's topic IS a job, and none for a period on the
 * agreed terms or on no topic — the answer the fire point hands over as
 * `subject.jobId`.
 */
export function threadLineNoticeJobId(period: ThreadLinePeriod | null): string | undefined {
  return period?.kind === "job" && period.jobId !== null ? period.jobId : undefined;
}

/**
 * The ids of the chats that have had one of these jobs as a topic, as a
 * subselect for {@link threadTopicPeriodsSql}'s `threadIds`: the history says
 * so, or — for a chat with no history — the chat row's own copy does.
 */
export function jobTopicThreadIdsSql(organizationId: string, jobIds: readonly string[]): SQL {
  return sql`
    SELECT ${threadTopics.threadId} FROM ${threadTopics}
      WHERE ${threadTopics.organizationId} = ${organizationId}
        AND ${threadTopics.kind} = 'job'
        AND ${inArray(threadTopics.ref, [...jobIds])}
    UNION
    SELECT ${threads.id} FROM ${threads}
      WHERE ${threads.organizationId} = ${organizationId}
        AND ${threads.subjectKind} = 'job'
        AND ${inArray(threads.subjectRef, [...jobIds])}`;
}
