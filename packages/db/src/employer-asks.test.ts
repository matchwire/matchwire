import {
  declinePatternDraftText,
  type EmployerFlowStage,
  type EmployerReportEvent,
  type JobBrief,
  SUPPORTED_LOCALES,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  ASK_RATE_MIN_PREVIOUS,
  ASK_RATE_THRESHOLD_PCT,
  type DeclineAnswerCluster,
  declineAnswerClusters,
  type EmployerAskFacts,
  type EmployerAskJobFacts,
  evaluateEmployerAsks,
} from "./employer-asks";
import { foldAgreedChoiceAnswers } from "./evaluation-requests";

/**
 * DB-free table tests: {@link evaluateEmployerAsks} is pure, so every
 * firing and non-firing
 * condition, the threshold constants, the tell-field dedupe, and the
 * suppression fold are pinned here without a database.
 */

const JOB_A = "aaaaaaaa-0000-4000-8000-000000000001";
const JOB_B = "aaaaaaaa-0000-4000-8000-000000000002";
const THREAD = "bbbbbbbb-0000-4000-8000-000000000001";

const at = (iso: string) => new Date(iso);

const event = (
  kind: EmployerReportEvent["kind"],
  occurredAt: Date,
  jobId: string,
  toState: EmployerReportEvent["toState"] = null,
): EmployerReportEvent => ({
  kind,
  occurredAt,
  jobId,
  candidateName: null,
  deciderName: null,
  toState,
  bad: false,
});

const stage = (
  name: EmployerFlowStage["stage"],
  count: number | null,
  rateFromPrevious: number | null,
): EmployerFlowStage => ({
  stage: name,
  measurable: count !== null,
  count,
  rateFromPrevious,
});

const brief = (overrides: Partial<JobBrief> = {}): JobBrief => ({
  meetCriteria: null,
  declineCriteria: null,
  salaryLatitude: null,
  talkingPoints: null,
  ...overrides,
});

const job = (overrides: Partial<EmployerAskJobFacts> = {}): EmployerAskJobFacts => ({
  jobId: JOB_A,
  brief: null,
  events: [],
  stages: [],
  declineClusters: [],
  ...overrides,
});

const facts = (overrides: Partial<EmployerAskFacts> = {}): EmployerAskFacts => ({
  jobs: [job()],
  drafts: [],
  responses: [],
  ...overrides,
});

const rulesOf = (result: { items: { rule: string }[] }) => result.items.map((entry) => entry.rule);

describe("the rate constants", () => {
  it("pins the rate constants", () => {
    expect(ASK_RATE_THRESHOLD_PCT).toBe(50);
    expect(ASK_RATE_MIN_PREVIOUS).toBe(3);
  });
});

describe("tell_unwritten", () => {
  it("uses the newest in-window event when both fields are null", () => {
    const result = evaluateEmployerAsks(
      facts({
        jobs: [
          job({
            events: [
              event("replied", at("2026-07-10T00:00:00Z"), JOB_A),
              event("interested", at("2026-07-01T00:00:00Z"), JOB_A),
            ],
          }),
        ],
      }),
    );
    expect(rulesOf(result)).toEqual(["tell_unwritten"]);
    expect(result.items[0]).toMatchObject({
      kind: "fact",
      jobId: JOB_A,
      source: { type: "event", kind: "replied", occurredAt: at("2026-07-10T00:00:00Z") },
      input: { kind: "tell", jobId: JOB_A },
      refKey: "",
    });
  });

  it("omits requests without an in-window source event", () => {
    expect(evaluateEmployerAsks(facts()).items).toEqual([]);
  });

  it("disappears when either field gains content even without an answer", () => {
    for (const written of [
      { meetCriteria: "Meeting criteria" },
      { talkingPoints: "Talking points" },
    ]) {
      const result = evaluateEmployerAsks(
        facts({
          jobs: [
            job({
              brief: brief(written),
              events: [event("interested", at("2026-07-01T00:00:00Z"), JOB_A)],
            }),
          ],
        }),
      );
      expect(rulesOf(result)).not.toContain("tell_unwritten");
    }
  });
});

describe("interview_criteria_gap", () => {
  const interviewEvents = [event("transition", at("2026-07-08T00:00:00Z"), JOB_A, "interviewing")];

  it("fires on an interviewing transition with null meetCriteria when tell_unwritten stays silent", () => {
    const result = evaluateEmployerAsks(
      facts({
        jobs: [job({ brief: brief({ talkingPoints: "Talking points" }), events: interviewEvents })],
      }),
    );
    expect(rulesOf(result)).toEqual(["interview_criteria_gap"]);
    expect(result.items[0]).toMatchObject({
      source: { type: "event", kind: "transition", occurredAt: at("2026-07-08T00:00:00Z") },
      input: { kind: "tell", jobId: JOB_A },
    });
  });

  it.each([
    { newest: "interview_confirmed", older: "transition" },
    { newest: "transition", older: "interview_confirmed" },
  ] as const)(
    "names the newest of a confirmed interview and a stage change ($newest)",
    ({ newest, older }) => {
      const interviewEvent = (kind: "interview_confirmed" | "transition", day: string) =>
        event(kind, at(day), JOB_A, kind === "transition" ? "interviewing" : null);
      const result = evaluateEmployerAsks(
        facts({
          jobs: [
            job({
              brief: brief({ talkingPoints: "Talking points" }),
              events: [
                event("replied", at("2026-07-10T00:00:00Z"), JOB_A),
                interviewEvent(newest, "2026-07-09T00:00:00Z"),
                interviewEvent(older, "2026-07-08T00:00:00Z"),
              ],
            }),
          ],
        }),
      );
      expect(rulesOf(result)).toEqual(["interview_criteria_gap"]);
      expect(result.items[0]?.source).toEqual({
        type: "event",
        kind: newest,
        occurredAt: at("2026-07-09T00:00:00Z"),
      });
    },
  );

  it("yields to tell_unwritten to allow one fact request per job and tell field", () => {
    const result = evaluateEmployerAsks(facts({ jobs: [job({ events: interviewEvents })] }));
    expect(rulesOf(result)).toEqual(["tell_unwritten"]);
  });

  it("stays silent when meetCriteria is written, or without a confirmed interview or interviewing transition", () => {
    expect(
      rulesOf(
        evaluateEmployerAsks(
          facts({
            jobs: [
              job({
                brief: brief({ meetCriteria: "Meeting criteria", talkingPoints: "Talking points" }),
                events: interviewEvents,
              }),
            ],
          }),
        ),
      ),
    ).toEqual([]);
    expect(
      rulesOf(
        evaluateEmployerAsks(
          facts({
            jobs: [
              job({
                brief: brief({ talkingPoints: "Talking points" }),
                events: [event("transition", at("2026-07-08T00:00:00Z"), JOB_A, "offered")],
              }),
            ],
          }),
        ),
      ),
    ).toEqual([]);
  });
});

describe("reply_rate_talking_points", () => {
  const lowReplyStages = (interested: number, rate: number | null) => [
    stage("interested", interested, null),
    stage("replied", 1, rate),
  ];

  it("fires on interested→replied rate < threshold × interested ≥ 3 × talkingPoints null", () => {
    const result = evaluateEmployerAsks(
      facts({
        jobs: [
          job({
            brief: brief({ meetCriteria: "Meeting criteria" }),
            stages: lowReplyStages(10, 30),
          }),
        ],
      }),
    );
    expect(rulesOf(result)).toEqual(["reply_rate_talking_points"]);
    expect(result.items[0]).toMatchObject({
      source: { type: "flow", from: "interested", to: "replied", ratePct: 30 },
      input: { kind: "tell", jobId: JOB_A },
    });
  });

  it("stays silent at the threshold boundary, under the denominator floor, and on a null rate", () => {
    const written = brief({ meetCriteria: "Meeting criteria" });
    // rate exactly 50 = not below the threshold.
    expect(
      rulesOf(
        evaluateEmployerAsks(
          facts({ jobs: [job({ brief: written, stages: lowReplyStages(10, 50) })] }),
        ),
      ),
    ).toEqual([]);
    // denominator 2 < ASK_RATE_MIN_PREVIOUS.
    expect(
      rulesOf(
        evaluateEmployerAsks(
          facts({ jobs: [job({ brief: written, stages: lowReplyStages(2, 40) })] }),
        ),
      ),
    ).toEqual([]);
    // `rateFromPrevious: null` (zero denominator, etc.) does not fire.
    expect(
      rulesOf(
        evaluateEmployerAsks(
          facts({ jobs: [job({ brief: written, stages: lowReplyStages(10, null) })] }),
        ),
      ),
    ).toEqual([]);
  });

  it("stays silent when talkingPoints is written, and yields to tell_unwritten", () => {
    expect(
      rulesOf(
        evaluateEmployerAsks(
          facts({
            jobs: [
              job({
                brief: brief({ meetCriteria: "Meeting criteria", talkingPoints: "Talking points" }),
                stages: lowReplyStages(10, 30),
              }),
            ],
          }),
        ),
      ),
    ).toEqual([]);
    const withEvent = evaluateEmployerAsks(
      facts({
        jobs: [
          job({
            events: [event("interested", at("2026-07-01T00:00:00Z"), JOB_A)],
            stages: lowReplyStages(10, 30),
          }),
        ],
      }),
    );
    expect(rulesOf(withEvent)).toEqual(["tell_unwritten"]);
  });
});

describe("interview_rate_slots", () => {
  const slotStages = (applied: number, rate: number | null) => [
    stage("applied", applied, null),
    stage("interviewing", 1, rate),
  ];

  it("links to the pipeline when at least three applications have a below-threshold interview rate", () => {
    const result = evaluateEmployerAsks(facts({ jobs: [job({ stages: slotStages(5, 20) })] }));
    expect(rulesOf(result)).toEqual(["interview_rate_slots"]);
    expect(result.items[0]).toMatchObject({
      source: { type: "flow", from: "applied", to: "interviewing", ratePct: 20 },
      input: { kind: "pipeline", jobId: JOB_A },
    });
  });

  it("stays silent at the boundary, under the floor, and on a null rate", () => {
    expect(
      rulesOf(evaluateEmployerAsks(facts({ jobs: [job({ stages: slotStages(5, 50) })] }))),
    ).toEqual([]);
    expect(
      rulesOf(evaluateEmployerAsks(facts({ jobs: [job({ stages: slotStages(2, 20) })] }))),
    ).toEqual([]);
    expect(
      rulesOf(evaluateEmployerAsks(facts({ jobs: [job({ stages: slotStages(5, null) })] }))),
    ).toEqual([]);
  });
});

describe("agent_draft rework only through the drafting boundary", () => {
  const draft = {
    jobId: JOB_A,
    threadId: THREAD,
    refKey: "draft:1",
    source: { type: "event", kind: "replied", occurredAt: at("2026-07-05T00:00:00Z") } as const,
  };

  it("appears ONLY when the provider returns refs — the default empty provider yields fact-only", () => {
    expect(rulesOf(evaluateEmployerAsks(facts()))).toEqual([]);
    const result = evaluateEmployerAsks(facts({ drafts: [draft] }));
    expect(rulesOf(result)).toEqual(["agent_draft"]);
    expect(result.items[0]).toMatchObject({
      kind: "rework",
      jobId: JOB_A,
      source: draft.source,
      input: { kind: "thread", threadId: THREAD },
      refKey: "draft:1",
    });
  });

  it("drops drafts for jobs outside the selection", () => {
    const stray = { ...draft, jobId: JOB_B };
    expect(evaluateEmployerAsks(facts({ drafts: [stray] })).items).toEqual([]);
  });
});

describe("decline_pattern_tell drafts from decline clusters", () => {
  const cluster = (overrides: Partial<DeclineAnswerCluster> = {}): DeclineAnswerCluster => ({
    aspect: "Can you join the on-call rotation?",
    answer: "Seems difficult",
    count: 3,
    from: at("2026-06-20T00:00:00Z"),
    to: at("2026-07-02T00:00:00Z"),
    ...overrides,
  });

  it("three declines trigger a records source, a tell link and pattern refKey (AC3–4)", () => {
    const result = evaluateEmployerAsks(facts({ jobs: [job({ declineClusters: [cluster()] })] }));
    expect(rulesOf(result)).toEqual(["decline_pattern_tell"]);
    expect(result.items[0]).toMatchObject({
      kind: "rework",
      jobId: JOB_A,
      source: {
        type: "records",
        aspect: "Can you join the on-call rotation?",
        answer: "Seems difficult",
        count: 3,
        from: at("2026-06-20T00:00:00Z"),
        to: at("2026-07-02T00:00:00Z"),
      },
      input: { kind: "tell", jobId: JOB_A },
      refKey: JSON.stringify(["Can you join the on-call rotation?", "Seems difficult"]),
    });
  });

  it("two declines fall below ASK_DECLINE_CLUSTER_MIN (AC4)", () => {
    expect(
      evaluateEmployerAsks(facts({ jobs: [job({ declineClusters: [cluster({ count: 2 })] })] }))
        .items,
    ).toEqual([]);
  });

  it("saving the draft in decline criteria prevents another suggestion (AC4)", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const written = brief({
        declineCriteria: `Existing condition\n${declinePatternDraftText(cluster(), locale)}`,
      });
      expect(
        evaluateEmployerAsks(
          facts({ jobs: [job({ brief: written, declineClusters: [cluster()] })] }),
        ).items,
      ).toEqual([]);
    }
    // Unrelated text cannot suppress the draft. The substring must match the draft itself.
    expect(
      evaluateEmployerAsks(
        facts({
          jobs: [
            job({
              brief: brief({ declineCriteria: "Another condition" }),
              declineClusters: [cluster()],
            }),
          ],
        }),
      ).items,
    ).toHaveLength(1);
  });

  it("viewing permanently suppresses the same refKey but allows new patterns (AC4)", () => {
    const viewed = {
      jobId: JOB_A,
      rule: "decline_pattern_tell" as const,
      refKey: JSON.stringify(["Can you join the on-call rotation?", "Seems difficult"]),
      response: "viewed" as const,
    };
    expect(
      evaluateEmployerAsks(
        facts({ jobs: [job({ declineClusters: [cluster()] })], responses: [viewed] }),
      ).items,
    ).toEqual([]);
    const other = cluster({ answer: "Likely available" });
    const result = evaluateEmployerAsks(
      facts({ jobs: [job({ declineClusters: [cluster(), other] })], responses: [viewed] }),
    );
    expect(result.items.map((entry) => entry.refKey)).toEqual([
      JSON.stringify(["Can you join the on-call rotation?", "Likely available"]),
    ]);
  });

  it("each cluster can produce a card even for the same job (R3)", () => {
    const result = evaluateEmployerAsks(
      facts({
        jobs: [
          job({
            declineClusters: [
              cluster({ count: 4 }),
              cluster({ aspect: "Late-night support", answer: "Seems difficult", count: 3 }),
            ],
          }),
        ],
      }),
    );
    expect(result.items.map((entry) => entry.rule)).toEqual([
      "decline_pattern_tell",
      "decline_pattern_tell",
    ]);
  });
});

describe("declineAnswerClusters pure aggregation (R2)", () => {
  const P1 = "cccccccc-0000-4000-8000-000000000001";
  const P2 = "cccccccc-0000-4000-8000-000000000002";
  const P3 = "cccccccc-0000-4000-8000-000000000003";
  const pair = (aspect: string, answer: string) => ({ aspect, answer });

  it("counts declined people sharing an aspect and answer and bounds the dates by the earliest and latest declines", () => {
    const clusters = declineAnswerClusters(
      [
        { personId: P1, declinedAt: at("2026-06-20T00:00:00Z") },
        { personId: P2, declinedAt: at("2026-07-02T00:00:00Z") },
        { personId: P3, declinedAt: at("2026-06-25T00:00:00Z") },
      ],
      new Map([
        [P1, [pair("On call", "Seems difficult")]],
        [P2, [pair("On call", "Seems difficult")]],
        [P3, [pair("On call", "Seems difficult"), pair("Late-night support", "Likely available")]],
      ]),
    );
    expect(clusters).toEqual([
      {
        aspect: "On call",
        answer: "Seems difficult",
        count: 3,
        from: at("2026-06-20T00:00:00Z"),
        to: at("2026-07-02T00:00:00Z"),
      },
      {
        aspect: "Late-night support",
        answer: "Likely available",
        count: 1,
        from: at("2026-06-25T00:00:00Z"),
        to: at("2026-06-25T00:00:00Z"),
      },
    ]);
  });

  it("counts repeated declines for one person once", () => {
    const clusters = declineAnswerClusters(
      [
        { personId: P1, declinedAt: at("2026-06-20T00:00:00Z") },
        { personId: P1, declinedAt: at("2026-07-01T00:00:00Z") },
      ],
      new Map([[P1, [pair("On call", "Seems difficult")]]]),
    );
    expect(clusters).toEqual([
      {
        aspect: "On call",
        answer: "Seems difficult",
        count: 1,
        from: at("2026-07-01T00:00:00Z"),
        to: at("2026-07-01T00:00:00Z"),
      },
    ]);
  });

  it("sorts by descending count then ascending aspect and answer", () => {
    const clusters = declineAnswerClusters(
      [
        { personId: P1, declinedAt: at("2026-06-20T00:00:00Z") },
        { personId: P2, declinedAt: at("2026-06-21T00:00:00Z") },
      ],
      new Map([
        [
          P1,
          [
            pair("Criterion B", "Response text"),
            pair("Criterion A", "e"),
            pair("Criterion A", "a"),
          ],
        ],
        [P2, [pair("Criterion B", "Response text")]],
      ]),
    );
    expect(clusters.map((c) => [c.aspect, c.answer, c.count])).toEqual([
      ["Criterion B", "Response text", 2],
      ["Criterion A", "a", 1],
      ["Criterion A", "e", 1],
    ]);
  });
});

describe("foldAgreedChoiceAnswers derives a person's answers (R2)", () => {
  const P1 = "dddddddd-0000-4000-8000-000000000001";
  const R1 = "eeeeeeee-0000-4000-8000-000000000001";
  const R2 = "eeeeeeee-0000-4000-8000-000000000002";

  it("counts only choice criteria where all submitting evaluators agree", () => {
    const agreed = foldAgreedChoiceAnswers([
      {
        personId: P1,
        requestId: R1,
        choiceAnswers: [
          { aspect: "On call", answer: "Seems difficult" },
          { aspect: "Late-night support", answer: "Likely available" },
        ],
      },
      {
        personId: P1,
        requestId: R2,
        choiceAnswers: [
          { aspect: "On call", answer: "Seems difficult" },
          { aspect: "Late-night support", answer: "Seems difficult" },
        ],
      },
    ]);
    expect(agreed.get(P1)).toEqual([{ aspect: "On call", answer: "Seems difficult" }]);
  });

  it("omits criteria unanswered by any submitting evaluator", () => {
    const agreed = foldAgreedChoiceAnswers([
      {
        personId: P1,
        requestId: R1,
        choiceAnswers: [{ aspect: "On call", answer: "Seems difficult" }],
      },
      { personId: P1, requestId: R2, choiceAnswers: [] },
    ]);
    expect(agreed.size).toBe(0);
  });

  it("orders by aspect then answer ascending", () => {
    const agreed = foldAgreedChoiceAnswers([
      {
        personId: P1,
        requestId: R1,
        choiceAnswers: [
          { aspect: "Criterion B", answer: "Response text" },
          { aspect: "Criterion A", answer: "Response text" },
        ],
      },
    ]);
    expect(agreed.get(P1)).toEqual([
      { aspect: "Criterion A", answer: "Response text" },
      { aspect: "Criterion B", answer: "Response text" },
    ]);
  });
});

describe("suppression rules for derived suggestions", () => {
  const firing = () =>
    facts({
      jobs: [job({ events: [event("interested", at("2026-07-01T00:00:00Z"), JOB_A)] })],
    });

  it("`none` hides the same (job, rule, refKey) for good; `viewed` hides the rework ref", () => {
    expect(
      evaluateEmployerAsks({
        ...firing(),
        responses: [{ jobId: JOB_A, rule: "tell_unwritten", refKey: "", response: "none" }],
      }).items,
    ).toEqual([]);
    const draft = {
      jobId: JOB_A,
      threadId: THREAD,
      refKey: "draft:1",
      source: { type: "event", kind: "replied", occurredAt: at("2026-07-05T00:00:00Z") } as const,
    };
    expect(
      evaluateEmployerAsks(
        facts({
          drafts: [draft],
          responses: [{ jobId: JOB_A, rule: "agent_draft", refKey: "draft:1", response: "viewed" }],
        }),
      ).items,
    ).toEqual([]);
    // A NEW draft (new refKey) is a NEW ask — the old viewed does not hide it.
    expect(
      evaluateEmployerAsks(
        facts({
          drafts: [{ ...draft, refKey: "draft:2" }],
          responses: [{ jobId: JOB_A, rule: "agent_draft", refKey: "draft:1", response: "viewed" }],
        }),
      ).items,
    ).toHaveLength(1);
  });

  it("later allows resurfacing and have defers removal to the underlying fact", () => {
    for (const response of ["later", "have"] as const) {
      expect(
        evaluateEmployerAsks({
          ...firing(),
          responses: [{ jobId: JOB_A, rule: "tell_unwritten", refKey: "", response }],
        }).items,
      ).toHaveLength(1);
    }
  });

  it("suppression is keyed — another job's or another rule's `none` does not hide", () => {
    expect(
      evaluateEmployerAsks({
        ...firing(),
        responses: [
          { jobId: JOB_B, rule: "tell_unwritten", refKey: "", response: "none" },
          { jobId: JOB_A, rule: "interview_rate_slots", refKey: "", response: "none" },
        ],
      }).items,
    ).toHaveLength(1);
  });
});

describe("merging across jobs", () => {
  it("evaluates per job in selection order and keeps every entry sourced", () => {
    const result = evaluateEmployerAsks(
      facts({
        jobs: [
          job({ events: [event("interested", at("2026-07-01T00:00:00Z"), JOB_A)] }),
          job({ jobId: JOB_B, stages: [stage("applied", 5, null), stage("interviewing", 1, 10)] }),
        ],
      }),
    );
    expect(result.items.map((entry) => [entry.jobId, entry.rule])).toEqual([
      [JOB_A, "tell_unwritten"],
      [JOB_B, "interview_rate_slots"],
    ]);
    for (const entry of result.items) {
      expect(entry.source).toBeDefined();
      expect(entry.input).toBeDefined();
    }
  });
});
