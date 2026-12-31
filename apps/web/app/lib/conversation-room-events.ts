import type {
  AgentActivityKind,
  EngagementTimeline,
  EngagementTimelineEntry,
  MessageOrigin,
  StrongInterestKind,
} from "@matchwire/schema";
import { foldAgentRuns, type ThreadSegment } from "../components/message-labels";

/**
 * THE one pure derivation of conversation-room system rows — facts only from real records; never write or invent an
 * absent fact. Sources:
 *
 * - Thread opening (`threads.created_at`) — always present: the scout-arrival row, or the mutual-established
 *   row when the conversation was born from the mutual completion (ADR-0142 — the read model's at-birth fold
 *   `openedByMutualAt`; a scout was never sent, so the row must not claim one).
 * - Pair with a ledger (`getEngagementTimeline` non-null): the ledger's own non-message entries verbatim (triage
 *   verbs, mutual/disclosure facts, slot proposals/confirmations, decisions), reusing the SAME derivation as the
 *   engagement page rather than a second UNION.
 * - Off-ledger (timeline null: untriaged or passed without ever becoming mutual): the fold-derived minimal set,
 *   using the person's winning strong verb as a synthetic interest entry (`strongOccurredAt`).
 * - Agent narration: one row per REAL `agent_activity_events` row for this person×job; absence renders nothing.
 *
 * Pure and Date/ISO-string tolerant (loader serialization); rendering maps entries through the shared
 * `engagementEntryText` / catalog labels.
 */

/** One sys row of the room, `(occurredAt, id)`-sortable. */
export type ConversationRoomSysEvent =
  | { type: "arrival"; id: string; occurredAt: Date | string }
  /**
   * The chat opened on a mutual (ADR-0142). Like {@link agreedTermsOpened}
   * it holds the topic history's FIRST seat (`turn` 0, {@link RoomSysRow}),
   * so it stands above every topic change of its millisecond.
   */
  | { type: "mutualOpened"; id: string; occurredAt: Date | string; turn: 0 }
  /**
   * The chat was born on the agreed terms: the person answered
   * interested to a proposal of terms independent of any job posting —
   * mutual interest that holds no job — and the chat opened with the
   * agreement as its topic from the start. The ONE line history keeps of
   * such an agreement (no `agreementReached` row exists: the birth topic
   * already is the agreement).
   */
  | { type: "agreedTermsOpened"; id: string; occurredAt: Date | string; turn: 0 }
  /**
   * The chat turned to another job on a later mutual (one chat per company).
   * `turn` is the row's place in the topic history ({@link RoomSysRow}).
   */
  | {
      type: "topicChanged";
      id: string;
      occurredAt: Date | string;
      turn: number;
      title: string | null;
    }
  /**
   * The person answered that they wanted to proceed with the agreement and the chat's topic became the
   * agreed terms (ADR-0229) — the ONE line history keeps of an agreement:
   * the fact that it is independent of any posting, never the terms.
   */
  | {
      type: "agreementReached";
      id: string;
      occurredAt: Date | string;
      turn: number;
      agreementId: string;
    }
  /**
   * The company proposed jobs and/or terms AFTER the chat opened (product canon §3 6.: a later
   * proposal is a one-line event linked to
   * Decisions) — one row per proposal instant, whatever surface proposed
   * (the candidate's page, the chat, the MCP tool: the records hold no
   * surface). `open` says whether a row of it still awaits the person's
   * answer (the ring to Decisions); the answer itself never renders here.
   */
  | {
      type: "proposed";
      id: string;
      occurredAt: Date | string;
      jobs: { jobId: string; title: string | null }[];
      /** true ⇔ the proposal named terms independent of any job posting. */
      terms: boolean;
      open: boolean;
      /**
       * true ⇔ the terms row is among the rows still waiting: the ring then
       * opens the company's proposal seat; a waiting job is answered on the
       * person's match card, so the ring opens that tab instead.
       */
      termsOpen: boolean;
      /** The proposing staff member's name; null once that person is gone. */
      actorName: string | null;
    }
  /**
   * The candidate asked the company, from this chat, to propose another job
   * (ADR-0231, product canon §3 6.) — one row per request line of
   * the reader's page, closed ones included: the proposal that closed it is
   * its own `proposed` row, and no "closed" row is ever placed (the D-060 /
   * D-063 posture).
   */
  | { type: "proposalRequested"; id: string; occurredAt: Date | string }
  | {
      type: "timeline";
      id: string;
      occurredAt: Date | string;
      entry: Exclude<EngagementTimelineEntry, { source: "message" }>;
    }
  | { type: "agentActivity"; id: string; occurredAt: Date | string; kind: AgentActivityKind };

export function deriveConversationRoomEvents(input: {
  /** When the thread was born (`threads.created_at`). */
  receivedAt: Date | string;
  /** The candidate's own folded side; `strongOccurredAt` rides the verb. */
  mine: { strong?: StrongInterestKind; strongOccurredAt?: Date | string };
  /**
   * When the mutual that birthed this conversation completed (ADR-0142) —
   * the read model's at-birth fold (`ConversationEntry.openedByMutualAt`),
   * single-clock and dissolution-stable — or null for a scout-era thread.
   * Non-null replaces the arrival row with the mutual-established row: a
   * scout never arrived here, so the room must not claim one.
   */
  openedByMutualAt: Date | string | null;
  /** The pair's ledger — null when off-ledger (untriaged / passed without ever becoming mutual). */
  timeline: Pick<EngagementTimeline, "entries"> | null;
  /** The pair's real agent-activity rows (`listAgentActivityEventsForPersonJob`). */
  agentEvents: readonly { id: string; kind: AgentActivityKind; occurredAt: Date | string }[];
  /**
   * The chat's topic and its earlier topics (the read model's fold, newest
   * first). Every one but the birth topic is a topic change; the birth topic
   * is the opening row above.
   */
  topics?: Parameters<typeof topicChanges>[0];
  /**
   * The chat's FIRST topic as the read model saw it (`birthTopic`). The
   * fold may have folded it away (A → B → A keeps A's later turn), so the
   * birth is never derived from `topics`. Its `kind` says how the mutual
   * opening reads: a job (the mutual-established row) or the agreed terms
   * (the `agreedTermsOpened` row).
   */
  birthTopic?: Parameters<typeof topicChanges>[1];
  /**
   * The company's proposals after the chat opened (the read model's
   * `proposals`). When given, a ledger `offered` entry stamped at
   * one of these proposals' instants steps aside: the same proposal is the
   * `proposed` row (one fact, one sentence — D-046). The match is the
   * instant itself, never a clock comparison with the birth: the bundles
   * are grouped on the same `occurred_at` the ledger entry carries, so a
   * proposal the read model did not list (the one that opened the chat)
   * keeps its ledger sentence.
   */
  proposals?: Parameters<typeof proposalRows>[0];
  /**
   * The request lines of the reader's page of this chat (the read model's
   * `proposalRequests`): one row each, closed ones included.
   */
  proposalRequests?: Parameters<typeof proposalRequestRows>[0];
}): ConversationRoomSysEvent[] {
  const events: ConversationRoomSysEvent[] = [
    mutualOpeningRow({
      birthTopic: input.birthTopic ?? null,
      receivedAt: input.receivedAt,
      openedByMutualAt: input.openedByMutualAt,
      mutualOpenedId: "mutualOpened",
    }) ?? { type: "arrival", id: "arrival", occurredAt: input.receivedAt },
  ];

  // The opening stands at the birth on the database's clock, but the verbs
  // that completed the mutual carry the application's, which usually runs a
  // few milliseconds past the birth. The ledger rows up to the completion
  // therefore step back together, by the completion's lead over the birth
  // plus one millisecond: the completing verb lands just above the opening
  // and the ledger keeps its own order. Ordering only — each row's entry,
  // and so its sentence, keeps its instant.
  const birthAt = new Date(input.receivedAt).getTime();
  const completedAt =
    input.openedByMutualAt === null ? null : new Date(input.openedByMutualAt).getTime();
  const lead = completedAt !== null && completedAt >= birthAt ? completedAt - birthAt + 1 : 0;
  const ledgerOrderAt = (occurredAt: Date | string): Date | string => {
    const instant = new Date(occurredAt).getTime();
    return completedAt !== null && lead > 0 && instant <= completedAt
      ? new Date(instant - lead)
      : occurredAt;
  };

  const proposalInstants = new Set(
    (input.proposals ?? []).map((proposal) => new Date(proposal.occurredAt).getTime()),
  );
  if (input.timeline !== null) {
    for (const entry of input.timeline.entries) {
      // Message entries are the conversation itself — the room renders the
      // real bubbles, so the ledger's snippets would be a duplicate voice.
      if (entry.source === "message") continue;
      // A proposal the read model lists is the `proposed` row's fact: the
      // ledger's own `offered` entry at that instant would be the same fact
      // in a second sentence.
      if (
        entry.source === "interest" &&
        entry.direction === "job_to_person" &&
        entry.kind === "offered" &&
        proposalInstants.has(new Date(entry.occurredAt).getTime())
      ) {
        continue;
      }
      events.push({
        type: "timeline",
        id: `timeline:${entry.id}`,
        occurredAt: ledgerOrderAt(entry.occurredAt),
        entry,
      });
    }
  } else if (input.mine.strong !== undefined && input.mine.strongOccurredAt !== undefined) {
    // Minimal off-ledger set: the fold's winning strong verb, phrased through the SAME interest-entry
    // vocabulary the ledger uses (no second wording).
    events.push({
      type: "timeline",
      id: "interest:fold",
      occurredAt: ledgerOrderAt(input.mine.strongOccurredAt),
      entry: {
        source: "interest",
        id: "interest:fold",
        occurredAt: new Date(input.mine.strongOccurredAt),
        actor: "you",
        kind: input.mine.strong,
        direction: "person_to_job",
      },
    });
  }

  for (const topic of topicChanges(input.topics ?? [], input.birthTopic ?? null)) {
    events.push(topic);
  }

  for (const proposal of proposalRows(input.proposals ?? [])) {
    events.push(proposal);
  }

  for (const request of proposalRequestRows(input.proposalRequests ?? [])) {
    events.push(request);
  }

  for (const event of input.agentEvents) {
    events.push({
      type: "agentActivity",
      id: `agent:${event.id}`,
      occurredAt: event.occurredAt,
      kind: event.kind,
    });
  }

  return events.sort(byRoomOrder);
}

/**
 * The row that opens a chat born on a mutual (ADR-0142), shared by both
 * realms' rooms — or null for a chat a scout's first message opened, which
 * has no such fact. A chat born on the agreed terms opens with the
 * jobless agreement's one sentence instead of the job's row.
 *
 * It stands at the chat's birth (`receivedAt`): the opening message and the
 * topic changes are stamped on the same database clock, while the completion
 * (`openedByMutualAt`) is the application's and usually runs a few
 * milliseconds later, so it never orders the row. The opening message ties
 * with it and renders below it (a tie puts the sys rows first); a topic
 * change of the same millisecond renders below it by the history's first
 * seat, `turn` 0, never by the spelling of the ids. Ordering only — sys rows
 * render no timestamp.
 */
export function mutualOpeningRow(input: {
  birthTopic: RoomTopic | null;
  receivedAt: Date | string;
  openedByMutualAt: Date | string | null;
  /** The job opening's id (the rooms differ; each is a rendered `sys-<id>`). */
  mutualOpenedId: string;
}): Extract<ConversationRoomSysEvent, { type: "mutualOpened" | "agreedTermsOpened" }> | null {
  if (input.openedByMutualAt === null) return null;
  return {
    ...(input.birthTopic?.kind === "agreement"
      ? { type: "agreedTermsOpened" as const, id: "agreedTermsOpened" }
      : { type: "mutualOpened" as const, id: input.mutualOpenedId }),
    occurredAt: input.receivedAt,
    turn: 0,
  };
}

/** A topic of the chat as the read model hands it over. */
type RoomTopic =
  | { kind?: "job"; jobId: string; jobTitle: string | null; openedAt: Date | string }
  | { kind: "agreement"; agreementId: string; openedAt: Date | string };

/**
 * The topic-change rows of a chat: one per topic of the fold (newest first)
 * that is not the birth's, at the instant it opened. The birth is the read
 * model's FIRST row as it was, known by its topic AND its instant: the fold
 * keeps a job's later turn (A → B → A), so the topic alone does not tell it,
 * and a turn can share the birth's millisecond, so the instant alone does not
 * either; the thread's own clock, which a seed may backdate without the
 * other, is never asked. Shared by both realms' rooms. A job topic's turn is the
 * topic change row; the agreed-terms turn (ADR-0229) is the
 * `agreementReached` row — the one sentence history keeps of an agreement
 * (product canon §3 6.), so the record's own instant renders no row.
 */
export function topicChanges(
  topics: readonly RoomTopic[],
  birthTopic: RoomTopic | null,
): Extract<ConversationRoomSysEvent, { type: "topicChanged" | "agreementReached" }>[] {
  const refOf = (topic: RoomTopic) =>
    topic.kind === "agreement" ? `agreement:${topic.agreementId}` : `job:${topic.jobId}`;
  const isBirth = (topic: RoomTopic) =>
    birthTopic !== null &&
    refOf(topic) === refOf(birthTopic) &&
    new Date(topic.openedAt).getTime() === new Date(birthTopic.openedAt).getTime();
  return topics
    .map((topic, index) => ({ topic, turn: topics.length - index }))
    .filter(({ topic }) => !isBirth(topic))
    .map(({ topic, turn }) => {
      const iso = new Date(topic.openedAt).toISOString();
      if (topic.kind === "agreement") {
        return {
          type: "agreementReached" as const,
          id: `topic:agreement:${topic.agreementId}:${iso}`,
          occurredAt: topic.openedAt,
          turn,
          agreementId: topic.agreementId,
        };
      }
      return {
        type: "topicChanged" as const,
        id: `topic:${topic.jobId}:${iso}`,
        occurredAt: topic.openedAt,
        turn,
        title: topic.jobTitle,
      };
    });
}

/**
 * The proposal rows of a chat: one per proposal the company made
 * after the chat opened, at the proposal's instant — the read model's
 * bundles (`listPairProposalsSince` at the chat's birth) mapped one-to-one,
 * nothing derived and nothing invented. Shared by both realms' rooms, the
 * same shape as {@link topicChanges}; the row's id is the instant, the
 * bundle's only identity.
 */
export function proposalRows(
  proposals: readonly {
    occurredAt: Date | string;
    actor: { name: string } | null;
    jobs: readonly { jobId: string; title: string | null }[];
    terms: { agreementId: string } | null;
    open: boolean;
    termsOpen: boolean;
  }[],
): Extract<ConversationRoomSysEvent, { type: "proposed" }>[] {
  return proposals.map((proposal) => ({
    type: "proposed" as const,
    id: `proposed:${new Date(proposal.occurredAt).toISOString()}`,
    occurredAt: proposal.occurredAt,
    jobs: proposal.jobs.map((job) => ({ jobId: job.jobId, title: job.title })),
    terms: proposal.terms !== null,
    open: proposal.open,
    termsOpen: proposal.termsOpen,
    actorName: proposal.actor?.name ?? null,
  }));
}

/**
 * The proposal-request rows of a chat: one per request line of
 * the reader's page of it, at the request's instant — the read model's
 * `proposalRequests` mapped one-to-one, closed requests included (history
 * keeps the request; the proposal that closed it is the `proposed` row).
 * Shared by both realms' rooms, the same shape as {@link proposalRows}.
 */
export function proposalRequestRows(
  requests: readonly { requestId: string; requestedAt: Date | string }[],
): Extract<ConversationRoomSysEvent, { type: "proposalRequested" }>[] {
  return requests.map((request) => ({
    type: "proposalRequested" as const,
    id: `proposalRequested:${request.requestId}`,
    occurredAt: request.requestedAt,
  }));
}

/**
 * The least a sys row must carry to interleave: an id and an instant (the
 * employer room adds its own kinds). A topic change also carries its place in
 * the chat's topic history: the history is ordered at the database's
 * precision, and a `Date` is cut to the millisecond.
 */
export interface RoomSysRow {
  id: string;
  occurredAt: Date | string;
  turn?: number;
}

/**
 * The order of two sys rows: their instants, then two turns as the history
 * has them (the opening's 0 first), then the ids (every turn's id starts with
 * `topic:` and every opening's id sorts before it, so the turns stand
 * together among the ids and the two rules never cross).
 */
const byRoomOrder = (a: RoomSysRow, b: RoomSysRow) => {
  const at = new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime();
  if (at !== 0) return at;
  if (a.turn !== undefined && b.turn !== undefined) return a.turn - b.turn;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** One render item of the room: a sys row or a thread segment (bubble / agent run). */
export type ConversationRoomSegment<M, E extends RoomSysRow = ConversationRoomSysEvent> =
  | { kind: "sys"; event: E }
  | ThreadSegment<M>;

/**
 * Interleave sys rows with the conversation in `occurredAt` ascending order
 * (ties: sys rows first, in their own order, then the messages in the order
 * the read model lists them), folding agent
 * runs by reusing `foldAgentRuns` for each contiguous
 * message block: a sys row lands between bubbles and naturally BREAKS an
 * agent run, exactly like a human message does.
 */
export function interleaveConversationRoom<
  M extends { id: string; origin: MessageOrigin; createdAt: Date | string },
  E extends RoomSysRow = ConversationRoomSysEvent,
>(messages: readonly M[], events: readonly E[]): ConversationRoomSegment<M, E>[] {
  type Item = { at: number } & ({ t: "msg"; message: M } | { t: "sys"; event: E });
  // A stable sort over the sys rows in their order and the messages in the
  // read model's: a tie keeps both, the sys rows first.
  const items: Item[] = [
    ...[...events].sort(byRoomOrder).map((event) => ({
      t: "sys" as const,
      at: new Date(event.occurredAt).getTime(),
      event,
    })),
    ...messages.map((message) => ({
      t: "msg" as const,
      at: new Date(message.createdAt).getTime(),
      message,
    })),
  ].sort((a, b) => a.at - b.at);

  const segments: ConversationRoomSegment<M, E>[] = [];
  let block: M[] = [];
  const flush = () => {
    if (block.length > 0) segments.push(...foldAgentRuns(block));
    block = [];
  };
  for (const item of items) {
    if (item.t === "msg") {
      block.push(item.message);
    } else {
      flush();
      segments.push({ kind: "sys", event: item.event });
    }
  }
  flush();
  return segments;
}
