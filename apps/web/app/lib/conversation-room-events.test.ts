import type { EngagementTimelineEntry } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  deriveConversationRoomEvents,
  interleaveConversationRoom,
  proposalRequestRows,
  proposalRows,
  topicChanges,
} from "./conversation-room-events";

/**
 * Event records state only real facts; absent facts produce absent rows, never invented narration. Reuse the
 * ledger's non-message derivation when available; otherwise start with the minimal thread-arrival + fold facts.
 * System rows interleave with messages by `occurredAt`, naturally separating agent runs.
 */

const at = (iso: string) => new Date(iso);

describe("deriveConversationRoomEvents emits facts only", () => {
  it("shows only arrival without ledger, triage or agent activity", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: null,
      timeline: null,
      agentEvents: [],
    });
    expect(events).toEqual([
      { type: "arrival", id: "arrival", occurredAt: at("2026-07-01T00:00:00Z") },
    ]);
  });

  it("adds a derived interest row using ledger wording for a pass outside the ledger", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: { strong: "withdrawn", strongOccurredAt: at("2026-07-03T00:00:00Z") },
      openedByMutualAt: null,
      timeline: null,
      agentEvents: [],
    });
    expect(events.map((event) => event.type)).toEqual(["arrival", "timeline"]);
    const triage = events[1];
    if (triage?.type !== "timeline") throw new Error("expected timeline event");
    expect(triage.entry).toMatchObject({
      source: "interest",
      kind: "withdrawn",
      direction: "person_to_job",
      actor: "you",
    });
  });

  it("reuses non-message ledger entries intact without duplicating messages", () => {
    const entries: EngagementTimelineEntry[] = [
      {
        source: "interest",
        id: "i1",
        occurredAt: at("2026-07-02T00:00:00Z"),
        actor: "you",
        kind: "interested",
        direction: "person_to_job",
      },
      {
        source: "message",
        id: "m1",
        occurredAt: at("2026-07-02T01:00:00Z"),
        actor: "their_agent",
        snippet: "Bubble contains the text",
      },
      {
        source: "slot",
        id: "s1",
        occurredAt: at("2026-07-04T00:00:00Z"),
        actor: "their_agent",
        event: "proposed",
        startsAt: at("2026-07-10T01:00:00Z"),
        endsAt: null,
        response: null,
        cancelledBy: null,
        availabilityNote: null,
      },
    ];
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      // With a ledger, do not add the fold row; its interest entry already represents the same fact.
      // Scout-era room (openedByMutual false): arrival stays even though the pair is mutual now.
      mine: { strong: "interested", strongOccurredAt: at("2026-07-02T00:00:00Z") },
      openedByMutualAt: null,
      timeline: { entries },
      agentEvents: [],
    });
    expect(events.map((event) => event.id)).toEqual(["arrival", "timeline:i1", "timeline:s1"]);
  });

  it("replaces arrival with a mutual match after the completing action for openedByMutualAt (ADR-0142)", () => {
    const entries: EngagementTimelineEntry[] = [
      {
        source: "interest",
        id: "i1",
        occurredAt: at("2026-07-01T00:00:00Z"),
        actor: "you",
        kind: "interested",
        direction: "person_to_job",
      },
      {
        source: "interest",
        id: "i2",
        occurredAt: at("2026-07-02T00:00:00Z"),
        actor: "their_agent",
        kind: "offered",
        direction: "job_to_person",
      },
    ];
    const events = deriveConversationRoomEvents({
      // The thread was born AT the completion (the read model's at-birth fold).
      receivedAt: at("2026-07-02T00:00:01Z"),
      mine: { strong: "interested", strongOccurredAt: at("2026-07-01T00:00:00Z") },
      openedByMutualAt: at("2026-07-02T00:00:00Z"),
      timeline: { entries },
      agentEvents: [],
    });
    expect(events.map((event) => event.id)).toEqual(["timeline:i1", "timeline:i2", "mutualOpened"]);
    expect(events[2]).toEqual({
      type: "mutualOpened",
      id: "mutualOpened",
      occurredAt: at("2026-07-02T00:00:01Z"),
      turn: 0,
    });
  });

  it("preserves the original mutual opening after the match ends", () => {
    const entries: EngagementTimelineEntry[] = [
      {
        source: "interest",
        id: "i1",
        occurredAt: at("2026-07-01T00:00:00Z"),
        actor: "you",
        kind: "interested",
        direction: "person_to_job",
      },
      {
        source: "interest",
        id: "i2",
        occurredAt: at("2026-07-02T00:00:00Z"),
        actor: "their_agent",
        kind: "offered",
        direction: "job_to_person",
      },
      {
        source: "interest",
        id: "i3",
        occurredAt: at("2026-07-05T00:00:00Z"),
        actor: "you",
        kind: "withdrawn",
        direction: "person_to_job",
      },
    ];
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-02T00:00:01Z"),
      mine: { strong: "withdrawn", strongOccurredAt: at("2026-07-05T00:00:00Z") },
      openedByMutualAt: at("2026-07-02T00:00:00Z"),
      timeline: { entries },
      agentEvents: [],
    });
    expect(events.map((event) => event.type)).toEqual([
      "timeline",
      "timeline",
      "mutualOpened",
      "timeline",
    ]);
  });

  it("orders the match after its completing action even when that action postdates thread creation", () => {
    const entries: EngagementTimelineEntry[] = [
      {
        source: "interest",
        id: "i1",
        occurredAt: at("2026-07-01T00:00:00Z"),
        actor: "you",
        kind: "interested",
        direction: "person_to_job",
      },
      {
        source: "interest",
        id: "i2",
        // JS clock ahead of the DB clock: the completing verb's occurredAt
        // postdates the thread's birth instant.
        occurredAt: at("2026-07-02T00:00:02Z"),
        actor: "their_agent",
        kind: "offered",
        direction: "job_to_person",
      },
    ];
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-02T00:00:00Z"),
      mine: { strong: "interested", strongOccurredAt: at("2026-07-01T00:00:00Z") },
      openedByMutualAt: at("2026-07-02T00:00:02Z"),
      timeline: { entries },
      agentEvents: [],
    });
    expect(events.map((event) => event.id)).toEqual(["timeline:i1", "timeline:i2", "mutualOpened"]);
  });

  it("preserves both preceding actions in ledger order before the match despite clock skew without changing timestamps", () => {
    const entries: EngagementTimelineEntry[] = [
      {
        source: "interest",
        id: "i1",
        occurredAt: at("2026-07-02T00:00:00.003Z"),
        actor: "you",
        kind: "interested",
        direction: "person_to_job",
      },
      {
        source: "interest",
        id: "i2",
        occurredAt: at("2026-07-02T00:00:00.005Z"),
        actor: "their_agent",
        kind: "offered",
        direction: "job_to_person",
      },
      {
        source: "interest",
        id: "i3",
        occurredAt: at("2026-07-05T00:00:00Z"),
        actor: "you",
        kind: "withdrawn",
        direction: "person_to_job",
      },
    ];
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-02T00:00:00.000Z"),
      mine: { strong: "withdrawn", strongOccurredAt: at("2026-07-05T00:00:00Z") },
      openedByMutualAt: at("2026-07-02T00:00:00.005Z"),
      timeline: { entries },
      agentEvents: [],
    });
    expect(events.map((event) => event.id)).toEqual([
      "timeline:i1",
      "timeline:i2",
      "mutualOpened",
      "timeline:i3",
    ]);
    // Only the sort instant steps back, by the same amount for every row up
    // to the completion; the entries the sentences come from keep theirs.
    expect(events.map((event) => new Date(event.occurredAt).toISOString())).toEqual([
      "2026-07-01T23:59:59.997Z",
      "2026-07-01T23:59:59.999Z",
      "2026-07-02T00:00:00.000Z",
      "2026-07-05T00:00:00.000Z",
    ]);
    expect(events.flatMap((event) => (event.type === "timeline" ? [event.entry] : []))).toEqual(
      entries,
    );
  });

  it("orders derived actions before the match despite clock skew outside the ledger without changing timestamps", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-02T00:00:00.000Z"),
      mine: { strong: "interested", strongOccurredAt: at("2026-07-02T00:00:00.004Z") },
      openedByMutualAt: at("2026-07-02T00:00:00.004Z"),
      timeline: null,
      agentEvents: [],
    });
    expect(events.map((event) => event.id)).toEqual(["interest:fold", "mutualOpened"]);
    const fold = events[0];
    if (fold?.type !== "timeline") throw new Error("expected timeline event");
    expect(fold.entry.occurredAt).toEqual(at("2026-07-02T00:00:00.004Z"));
  });

  it("narrates only actual agent_activity_events in ascending occurredAt order", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-02T00:00:00Z"),
      mine: {},
      openedByMutualAt: null,
      timeline: null,
      agentEvents: [
        { id: "a2", kind: "frame_matched", occurredAt: at("2026-07-03T00:00:00Z") },
        { id: "a1", kind: "considered", occurredAt: at("2026-07-01T00:00:00Z") },
      ],
    });
    expect(events.map((event) => event.id)).toEqual(["agent:a1", "arrival", "agent:a2"]);
  });
});

describe("interleaveConversationRoom lets sys rows split runs naturally", () => {
  const message = (id: string, origin: "human" | "agent", iso: string) => ({
    id,
    origin,
    createdAt: iso,
  });

  it("interleaves by occurredAt and groups agent runs independently across system rows", () => {
    const messages = [
      message("m1", "agent", "2026-07-01T01:00:00Z"),
      message("m2", "agent", "2026-07-01T02:00:00Z"),
      message("m3", "agent", "2026-07-01T04:00:00Z"),
      message("m4", "human", "2026-07-01T05:00:00Z"),
    ];
    const segments = interleaveConversationRoom(messages, [
      { type: "arrival", id: "arrival", occurredAt: "2026-07-01T00:00:00Z" },
      {
        type: "agentActivity",
        id: "agent:x",
        kind: "considered",
        occurredAt: "2026-07-01T03:00:00Z",
      },
    ]);
    // Arrival → run(m1,m2) → sys → m3 (single message, not folded) → m4.
    expect(
      segments.map((segment) =>
        segment.kind === "sys" ? `sys:${segment.event.id}` : segment.kind,
      ),
    ).toEqual(["sys:arrival", "agentRun", "sys:agent:x", "message", "message"]);
  });

  it("matches foldAgentRuns without system rows", () => {
    const messages = [
      message("m1", "agent", "2026-07-01T01:00:00Z"),
      message("m2", "agent", "2026-07-01T02:00:00Z"),
    ];
    const segments = interleaveConversationRoom(messages, []);
    expect(segments.map((segment) => segment.kind)).toEqual(["agentRun"]);
  });
});

describe("topic changes (one chat per company, jobs as topics)", () => {
  it("records only subsequent topic changes at their opening time", () => {
    const rows = topicChanges(
      [
        { jobId: "b", jobTitle: "B", openedAt: at("2026-07-05T00:00:00Z") },
        { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
      ],
      { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
    );
    expect(rows).toEqual([
      {
        type: "topicChanged",
        id: "topic:b:2026-07-05T00:00:00.000Z",
        occurredAt: at("2026-07-05T00:00:00Z"),
        turn: 2,
        title: "B",
      },
    ]);
  });

  it("inserts topic changes chronologically in deriveConversationRoomEvents", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: at("2026-07-01T00:00:00Z"),
      timeline: null,
      agentEvents: [],
      topics: [
        { jobId: "b", jobTitle: "B", openedAt: at("2026-07-05T00:00:00Z") },
        { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
      ],
      birthTopic: { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
    });
    expect(events.map((event) => event.type)).toEqual(["mutualOpened", "topicChanged"]);
  });

  it("A → B → A: the birth is the read model's FIRST row, so BOTH turns are rows even though the fold keeps only A's later turn", () => {
    const rows = topicChanges(
      [
        { jobId: "a", jobTitle: "A", openedAt: at("2026-07-09T00:00:00Z") },
        { jobId: "b", jobTitle: "B", openedAt: at("2026-07-05T00:00:00Z") },
      ],
      { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
    );
    expect(
      rows.map((row) => [row.type === "topicChanged" ? row.title : null, row.occurredAt]),
    ).toEqual([
      ["A", at("2026-07-09T00:00:00Z")],
      ["B", at("2026-07-05T00:00:00Z")],
    ]);
  });
});

describe("turns the history tells apart and a millisecond does not", () => {
  // Opened on `n`, turned to `m`, then to `a`: the ids sort the other way round.
  const instant = at("2026-07-01T00:00:00.000Z");
  const topics = ["a", "m", "n"].map((jobId) => ({ jobId, jobTitle: jobId, openedAt: instant }));
  const birthTopic = { jobId: "n", jobTitle: "n", openedAt: instant };

  it("preserves history order for simultaneous changes including changes at creation", () => {
    const rows = topicChanges(topics, birthTopic);
    expect(rows.map((row) => row.id)).toEqual([
      `topic:a:${instant.toISOString()}`,
      `topic:m:${instant.toISOString()}`,
    ]);
    const derived = deriveConversationRoomEvents({
      receivedAt: instant,
      mine: {},
      openedByMutualAt: null,
      timeline: null,
      agentEvents: [],
      topics,
      birthTopic,
    });
    const inHistoryOrder = ["topic:m", "topic:a"];
    expect(derived.filter((row) => row.type === "topicChanged").map((row) => row.id)).toEqual(
      inHistoryOrder.map((id) => `${id}:${instant.toISOString()}`),
    );
    // The employer's room hands the rows over as they are: the interleaving orders them.
    // Messages of one millisecond keep the order the read model lists them in.
    const note = (id: string) => ({
      id,
      origin: "human" as const,
      createdAt: instant,
    });
    expect(
      interleaveConversationRoom([note("z"), note("b")], rows).map((segment) =>
        segment.kind === "sys"
          ? segment.event.id.slice(0, 7)
          : segment.kind === "message"
            ? segment.message.id
            : segment.kind,
      ),
    ).toEqual([...inHistoryOrder, "z", "b"]);
  });
});

describe("the opening row stands at the chat's birth, above its opening message and every topic change", () => {
  // The birth, the opening message and the topic changes are stamped on the
  // database's clock; the completing verbs on the application's, which
  // usually runs a few milliseconds past the birth.
  const birth = "2026-07-01T00:00:00.000Z";
  const plus = (ms: number) => new Date(new Date(birth).getTime() + ms).toISOString();
  const note = (id: string, iso: string) => ({
    id,
    origin: "human" as const,
    createdAt: iso,
  });
  const room = (input: { completedAt: string; switchedAt?: string }) => {
    const birthTopic = { jobId: "a", jobTitle: "A", openedAt: birth };
    const events = deriveConversationRoomEvents({
      receivedAt: birth,
      mine: { strong: "interested", strongOccurredAt: "2026-06-30T00:00:00Z" },
      openedByMutualAt: input.completedAt,
      timeline: {
        entries: [
          {
            source: "interest",
            id: "mine",
            occurredAt: new Date("2026-06-30T00:00:00Z"),
            actor: "you",
            kind: "interested",
            direction: "person_to_job",
          },
          {
            source: "interest",
            id: "completing",
            occurredAt: new Date(input.completedAt),
            actor: "their_agent",
            kind: "offered",
            direction: "job_to_person",
          },
        ],
      },
      agentEvents: [],
      topics:
        input.switchedAt === undefined
          ? [birthTopic]
          : [{ jobId: "b", jobTitle: "B", openedAt: input.switchedAt }, birthTopic],
      birthTopic,
    });
    return interleaveConversationRoom([note("hitokoto", birth)], events).map((segment) =>
      segment.kind === "sys"
        ? segment.event.id.replace(/:\d{4}-.*$/, "")
        : segment.kind === "message"
          ? segment.message.id
          : segment.kind,
    );
  };

  it("orders the match before the initial message even for simultaneous or late completion", () => {
    for (const completedAt of [plus(4), birth]) {
      expect(room({ completedAt })).toEqual([
        "timeline:mine",
        "timeline:completing",
        "mutualOpened",
        "hitokoto",
      ]);
    }
  });

  it("puts the match before topic changes at creation or before completion", () => {
    expect(room({ completedAt: plus(6), switchedAt: plus(3) })).toEqual([
      "timeline:mine",
      "timeline:completing",
      "mutualOpened",
      "hitokoto",
      "topic:b",
    ]);
    // System events sort ahead of messages at the same instant.
    expect(room({ completedAt: plus(6), switchedAt: birth })).toEqual([
      "timeline:mine",
      "timeline:completing",
      "mutualOpened",
      "topic:b",
      "hitokoto",
    ]);
  });
});

describe("the agreed terms as a topic (ADR-0229)", () => {
  it("interleaves agreementReached rows keyed by topic:agreement:<id>:<iso> with job changes", () => {
    const rows = topicChanges(
      [
        { kind: "agreement", agreementId: "ag-1", openedAt: at("2026-07-09T00:00:00Z") },
        { jobId: "b", jobTitle: "B", openedAt: at("2026-07-05T00:00:00Z") },
        { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
      ],
      { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
    );
    expect(rows).toEqual([
      {
        type: "agreementReached",
        id: "topic:agreement:ag-1:2026-07-09T00:00:00.000Z",
        occurredAt: at("2026-07-09T00:00:00Z"),
        turn: 3,
        agreementId: "ag-1",
      },
      {
        type: "topicChanged",
        id: "topic:b:2026-07-05T00:00:00.000Z",
        occurredAt: at("2026-07-05T00:00:00Z"),
        turn: 2,
        title: "B",
      },
    ]);
  });

  it("omits an initial agreement topic from changes (case D)", () => {
    expect(
      topicChanges(
        [{ kind: "agreement", agreementId: "ag-1", openedAt: at("2026-07-01T00:00:00Z") }],
        { kind: "agreement", agreementId: "ag-1", openedAt: at("2026-07-01T00:00:00Z") },
      ),
    ).toEqual([]);
  });

  it("uses agreedTermsOpened without agreementReached for initial agreements and mutualOpened for jobs", () => {
    const born = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: at("2026-07-01T00:00:00Z"),
      timeline: null,
      agentEvents: [],
      topics: [{ kind: "agreement", agreementId: "ag-1", openedAt: at("2026-07-01T00:00:00Z") }],
      birthTopic: {
        kind: "agreement",
        agreementId: "ag-1",
        openedAt: at("2026-07-01T00:00:00Z"),
      },
    });
    expect(born.map((event) => [event.type, event.id])).toEqual([
      ["agreedTermsOpened", "agreedTermsOpened"],
    ]);
    expect(born[0]).toMatchObject({ occurredAt: at("2026-07-01T00:00:00Z"), turn: 0 });
    const job = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: at("2026-07-01T00:00:00Z"),
      timeline: null,
      agentEvents: [],
      topics: [{ jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") }],
      birthTopic: {
        kind: "job",
        jobId: "a",
        jobTitle: "A",
        openedAt: at("2026-07-01T00:00:00Z"),
      },
    });
    expect(job.map((event) => event.type)).toEqual(["mutualOpened"]);
    // A scout-era chat whose first topic is the agreement is still an arrival, never a mutual.
    const scouted = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: null,
      timeline: null,
      agentEvents: [],
      birthTopic: {
        kind: "agreement",
        agreementId: "ag-1",
        openedAt: at("2026-07-01T00:00:00Z"),
      },
    });
    expect(scouted.map((event) => event.type)).toEqual(["arrival"]);
  });

  it("orders agreements alongside topic changes without adding a recording event", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: at("2026-07-01T00:00:00Z"),
      timeline: null,
      agentEvents: [],
      topics: [
        { kind: "agreement", agreementId: "ag-1", openedAt: at("2026-07-09T00:00:00Z") },
        { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
      ],
      birthTopic: { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
    });
    expect(events.map((event) => event.type)).toEqual(["mutualOpened", "agreementReached"]);
  });
});

describe("proposals after the chat opened", () => {
  const proposal = (
    overrides: Partial<Parameters<typeof proposalRows>[0][number]> = {},
  ): Parameters<typeof proposalRows>[0][number] => ({
    occurredAt: at("2026-07-10T00:00:00Z"),
    actor: { name: "Taro Recruiter" },
    jobs: [
      { jobId: "b", title: "Job B" },
      { jobId: "c", title: "Job C" },
    ],
    terms: { agreementId: "t1" },
    open: true,
    termsOpen: true,
    ...overrides,
  });

  it("emits one proposed:<iso> row per proposal with ordered job titles, boolean terms and only the actor name", () => {
    expect(proposalRows([proposal()])).toEqual([
      {
        type: "proposed",
        id: "proposed:2026-07-10T00:00:00.000Z",
        occurredAt: at("2026-07-10T00:00:00Z"),
        jobs: [
          { jobId: "b", title: "Job B" },
          { jobId: "c", title: "Job C" },
        ],
        terms: true,
        open: true,
        termsOpen: true,
        actorName: "Taro Recruiter",
      },
    ]);
    // A terms-only bundle, a gone actor, a gone job: nothing invented.
    expect(
      proposalRows([
        proposal({
          jobs: [{ jobId: "b", title: null }],
          terms: null,
          actor: null,
          open: false,
          termsOpen: false,
        }),
      ]),
    ).toEqual([
      expect.objectContaining({
        jobs: [{ jobId: "b", title: null }],
        terms: false,
        open: false,
        termsOpen: false,
        actorName: null,
      }),
    ]);
  });

  it("replaces coincident offered events with one proposal row and preserves unmatched offers regardless of timing", () => {
    const entries: EngagementTimelineEntry[] = [
      {
        source: "interest",
        id: "before",
        occurredAt: at("2026-07-01T00:00:00Z"),
        actor: "their_agent",
        kind: "offered",
        direction: "job_to_person",
      },
      {
        source: "interest",
        id: "mine",
        occurredAt: at("2026-07-01T00:00:01Z"),
        actor: "you",
        kind: "interested",
        direction: "person_to_job",
      },
      {
        source: "interest",
        id: "after",
        occurredAt: at("2026-07-10T00:00:00Z"),
        actor: "their_agent",
        kind: "offered",
        direction: "job_to_person",
      },
    ];
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:02Z"),
      mine: { strong: "interested", strongOccurredAt: at("2026-07-01T00:00:01Z") },
      openedByMutualAt: at("2026-07-01T00:00:01Z"),
      timeline: { entries },
      agentEvents: [],
      proposals: [proposal({ jobs: [{ jobId: "topic", title: "Job A" }], terms: null })],
    });
    expect(events.map((event) => event.id)).toEqual([
      "timeline:before",
      "timeline:mine",
      "mutualOpened",
      "proposed:2026-07-10T00:00:00.000Z",
    ]);
    // The match is the instant, not "after the birth": a birth offer whose
    // caller clock ran ahead of the thread's own keeps its ledger sentence
    // when the read model (bounded on the database clock) did not list it.
    const skewed = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: { strong: "interested", strongOccurredAt: at("2026-07-01T00:00:01Z") },
      openedByMutualAt: at("2026-07-01T00:00:01Z"),
      timeline: {
        entries: [
          {
            source: "interest",
            id: "birth-offer",
            occurredAt: at("2026-07-01T00:00:03Z"),
            actor: "their_agent",
            kind: "offered",
            direction: "job_to_person",
          },
        ],
      },
      agentEvents: [],
      proposals: [],
    });
    expect(skewed.map((event) => event.id)).toContain("timeline:birth-offer");
    // Without the bundles (a host that predates them), the ledger keeps its own row.
    const ledgerOnly = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:02Z"),
      mine: { strong: "interested", strongOccurredAt: at("2026-07-01T00:00:01Z") },
      openedByMutualAt: at("2026-07-01T00:00:01Z"),
      timeline: { entries },
      agentEvents: [],
    });
    expect(ledgerOnly.map((event) => event.id)).toContain("timeline:after");
  });

  it("interleaves proposal groups with topic changes by ascending occurredAt", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: at("2026-07-01T00:00:00Z"),
      timeline: null,
      agentEvents: [],
      topics: [
        { jobId: "b", jobTitle: "B", openedAt: at("2026-07-12T00:00:00Z") },
        { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
      ],
      birthTopic: { jobId: "a", jobTitle: "A", openedAt: at("2026-07-01T00:00:00Z") },
      proposals: [
        proposal({ occurredAt: at("2026-07-15T00:00:00Z") }),
        proposal({ occurredAt: at("2026-07-10T00:00:00Z") }),
      ],
    });
    expect(events.map((event) => event.id)).toEqual([
      "mutualOpened",
      "proposed:2026-07-10T00:00:00.000Z",
      "topic:b:2026-07-12T00:00:00.000Z",
      "proposed:2026-07-15T00:00:00.000Z",
    ]);
  });
});

describe("proposal requests", () => {
  const request = (requestId: string, requestedAt: string) => ({
    requestId,
    requestedAt: at(requestedAt),
  });

  it("retains one proposalRequested:<requestId> row at requested_at even after closure without a closing event", () => {
    expect(
      proposalRequestRows([
        request("r1", "2026-07-10T00:00:00Z"),
        request("r2", "2026-07-12T00:00:00Z"),
      ]),
    ).toEqual([
      {
        type: "proposalRequested",
        id: "proposalRequested:r1",
        occurredAt: at("2026-07-10T00:00:00Z"),
      },
      {
        type: "proposalRequested",
        id: "proposalRequested:r2",
        occurredAt: at("2026-07-12T00:00:00Z"),
      },
    ]);
    expect(proposalRequestRows([])).toEqual([]);
  });

  it("sorts requests with proposals by occurredAt and id and retains both requests alongside the fulfilling proposal", () => {
    const events = deriveConversationRoomEvents({
      receivedAt: at("2026-07-01T00:00:00Z"),
      mine: {},
      openedByMutualAt: null,
      timeline: null,
      agentEvents: [],
      proposals: [
        {
          occurredAt: at("2026-07-11T00:00:00Z"),
          actor: { name: "Taro Recruiter" },
          jobs: [{ jobId: "b", title: "Job B" }],
          terms: null,
          open: true,
          termsOpen: false,
        },
      ],
      proposalRequests: [
        request("r1", "2026-07-10T00:00:00Z"),
        request("r2", "2026-07-12T00:00:00Z"),
      ],
    });
    expect(events.map((event) => event.id)).toEqual([
      "arrival",
      "proposalRequested:r1",
      "proposed:2026-07-11T00:00:00.000Z",
      "proposalRequested:r2",
    ]);
  });
});
