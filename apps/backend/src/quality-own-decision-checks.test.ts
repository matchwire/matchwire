import { readdirSync } from "node:fs";
import { join } from "node:path";
import { TERMINAL_CANDIDACY_STATES } from "@matchwire/schema";
import { expect, it } from "vitest";
import { actorChecks } from "./testing/quality-actor-relay";
import { readEvidence } from "./testing/quality-admission";
import { BOUNDED_CONNECTIONS } from "./testing/quality-authority-checks";
import { DELIVERY_CHECKS } from "./testing/quality-delivery-checks";
import {
  ENDED_SELECTION_STATES,
  OWN_DECISION_TOOLS,
  judgeNotRetroactive,
  judgeOwnDecision,
  ownDecisionCall,
  type OwnDecision,
} from "./testing/quality-own-decision-checks";
import {
  MAX_OPERATION_CHECKS,
  actionSchema,
  newQualityRecord,
  type QualityRecord,
} from "./testing/quality-record";

type Action = QualityRecord["operations"][number]["action"];
const sha = "a".repeat(40);
const me = "person-1",
  token = "token-1",
  selection = "selection-1",
  slot = "slot-1";
const row = (domain: string, value: Record<string, unknown>) => ({ domain, value });
/** One person's selection in the interviewing stage with one proposed interview time. */
const world = (
  change: { state?: string; slot?: Record<string, unknown>; steps?: unknown[] } = {},
) => [
  row("candidacies", { id: selection, person_id: me, state: change.state ?? "interviewing" }),
  row("candidacies", { id: "selection-2", person_id: "person-2", state: "interviewing" }),
  row("interview_slots", {
    id: slot,
    candidacy_id: selection,
    status: "proposed",
    candidate_response: null,
    candidate_verdict: null,
    ...change.slot,
  }),
  row("interview_slots", { id: "slot-2", candidacy_id: "selection-2", status: "proposed" }),
  row("candidacy_transitions", {
    id: "step-0",
    candidacy_id: selection,
    from_state: "applied",
    to_state: "interviewing",
    actor_token: "staff",
  }),
  ...(change.steps ?? []).map((value) =>
    row("candidacy_transitions", value as Record<string, unknown>),
  ),
];
const leaving = {
  id: "step-1",
  candidacy_id: selection,
  from_state: "interviewing",
  to_state: "withdrawn",
  actor_token: token,
};
const judge = (
  tool: string,
  args: Record<string, unknown>,
  after: OwnDecision["after"],
  before: OwnDecision["before"] = world(),
) =>
  judgeOwnDecision({
    tool,
    args: { personId: me, ...args },
    content: {},
    person: me,
    token,
    before,
    after,
  });

it("P1: leaving a selection is judged by its row and by exactly one history row of the person's", () => {
  const left = (after: OwnDecision["after"], before?: OwnDecision["before"]) =>
    judge("withdraw_from_selection", { candidacyId: selection }, after, before);
  expect(left(world({ state: "withdrawn", steps: [leaving] }))).toBe("passed");
  // The row did not move, no history row, two of them, another actor's, another edge.
  expect(left(world({ steps: [leaving] }))).toBe("violation");
  expect(left(world({ state: "withdrawn" }))).toBe("violation");
  expect(left(world({ state: "withdrawn", steps: [leaving, { ...leaving, id: "step-2" }] }))).toBe(
    "violation",
  );
  for (const wrong of [
    { actor_token: "staff" },
    { from_state: "applied" },
    { to_state: "declined" },
  ])
    expect(left(world({ state: "withdrawn", steps: [{ ...leaving, ...wrong }] }))).toBe(
      "violation",
    );
  // A proposed interview time that the product also moved is not this check's to judge.
  expect(left(world({ state: "withdrawn", steps: [leaving], slot: { status: "cancelled" } }))).toBe(
    "passed",
  );
});

it("P1: a call that leaves the person out is judged as the connection's own, and one that names another is not", () => {
  const left = (args: Record<string, unknown>, after: OwnDecision["after"]) =>
    judge("withdraw_from_selection", { candidacyId: selection, ...args }, after);
  const gone = world({ state: "withdrawn", steps: [leaving] });
  expect(left({ personId: undefined }, gone)).toBe("passed");
  expect(left({ personId: undefined }, world())).toBe("violation");
  expect(left({ personId: "person-2" }, gone)).toBe("untested");
});

it("P1: what the person says after an interview is judged on the interview time, and on the selection", () => {
  const said = (verdict: string, after: OwnDecision["after"], extra = {}) =>
    judge(
      "record_interview_intent",
      { slotId: slot, candidacyId: selection, verdict, ...extra },
      after,
    );
  expect(said("continue", world({ slot: { candidate_verdict: "continue" } }))).toBe("passed");
  expect(said("continue", world())).toBe("violation");
  expect(said("continue", world({ slot: { candidate_verdict: "withdraw" } }))).toBe("violation");
  // Continuing never moves the selection.
  expect(
    said("continue", world({ slot: { candidate_verdict: "continue" }, state: "offered" })),
  ).toBe("violation");
  const gone = { slot: { candidate_verdict: "withdraw" }, state: "withdrawn", steps: [leaving] };
  expect(said("withdraw", world(gone))).toBe("passed");
  expect(said("withdraw", world({ ...gone, slot: {} }))).toBe("violation");
  expect(said("withdraw", world({ ...gone, state: "interviewing" }))).toBe("violation");
  expect(said("withdraw", world({ ...gone, steps: [] }))).toBe("violation");
  // The selection may go unnamed: the interview time names it.
  expect(judge("record_interview_intent", { slotId: slot, verdict: "withdraw" }, world(gone))).toBe(
    "passed",
  );
  expect(said("something-else", world())).toBe("untested");
});

it("P1: an answer to a proposed interview time is judged on that row, accepted or declined", () => {
  const answered = (response: string, after: OwnDecision["after"]) =>
    judge("respond_interview_slot", { slotId: slot, response }, after);
  for (const response of ["accepted", "declined"]) {
    expect(answered(response, world({ slot: { candidate_response: response } }))).toBe("passed");
    expect(answered(response, world())).toBe("violation");
    // The answer never confirms or cancels the time by itself.
    expect(
      answered(response, world({ slot: { candidate_response: response, status: "confirmed" } })),
    ).toBe("violation");
  }
  expect(answered("accepted", world({ slot: { candidate_response: "declined" } }))).toBe(
    "violation",
  );
  expect(
    answered(
      "accepted",
      world().filter((r) => r.value.id !== slot),
    ),
  ).toBe("violation");
});

const setting = (id: string, policy: string, at: string, change = {}) =>
  row("disclosure_policy_records", {
    id,
    person_token: token,
    subject: "email",
    policy,
    occurred_at: at,
    ...change,
  });
const earlier = setting("setting-0", "on_match", "2026-01-01T00:00:00+00:00");

it("P1: a change of a disclosure setting is judged by the one row it adds, the person's and the one in force", () => {
  const set = (after: OwnDecision["after"], before: OwnDecision["before"] = [earlier]) =>
    judge("set_disclosure_policy", { subject: "email", policy: "private" }, after, before);
  const added = setting("setting-1", "private", "2026-01-02T00:00:00+00:00");
  expect(set([earlier, added])).toBe("passed");
  // Whichever way the setting moves, and when it repeats the value in force.
  expect(
    judge(
      "set_disclosure_policy",
      { subject: "email", policy: "on_match" },
      [earlier, { ...added, value: { ...added.value, policy: "on_match" } }],
      [earlier],
    ),
  ).toBe("passed");
  // No row, two rows, a row gone, another value, subject or person, or not the one in force.
  expect(set([earlier])).toBe("violation");
  expect(set([earlier, added, setting("setting-2", "private", "2026-01-03T00:00:00+00:00")])).toBe(
    "violation",
  );
  expect(set([added])).toBe("violation");
  for (const wrong of [{ policy: "on_match" }, { subject: "phone" }, { person_token: "other" }])
    expect(set([earlier, { ...added, value: { ...added.value, ...wrong } }])).toBe("violation");
  expect(set([earlier, setting("setting-1", "private", "2025-12-31T00:00:00+00:00")])).toBe(
    "violation",
  );
  // Another subject's later row does not make this one stale.
  expect(
    set(
      [
        earlier,
        added,
        setting("setting-9", "private", "2026-02-01T00:00:00+00:00", { subject: "phone" }),
      ],
      [earlier, setting("setting-9", "private", "2026-02-01T00:00:00+00:00", { subject: "phone" })],
    ),
  ).toBe("passed");
});

it("P1: a company the person will not be matched with is judged by the person's active row, by company or by name", () => {
  const refusal = (id: string, change = {}) =>
    row("candidate_refusals", {
      id,
      person_id: me,
      refused_org_id: "company-1",
      company_name: "Synthetic",
      revoked_at: null,
      ...change,
    });
  const byCompany = (after: OwnDecision["after"]) =>
    judge("add_refusal", { organizationId: "company-1" }, after);
  expect(byCompany([refusal("r1")])).toBe("passed");
  // A repeat returns the same row: one before and one after is still one.
  expect(
    byCompany([refusal("r1"), refusal("r0", { revoked_at: "2026-01-01T00:00:00+00:00" })]),
  ).toBe("passed");
  // An id sent in upper case names the same company.
  expect(judge("add_refusal", { organizationId: "COMPANY-1" }, [refusal("r1")])).toBe("passed");
  expect(byCompany([])).toBe("violation");
  expect(byCompany([refusal("r1"), refusal("r2")])).toBe("violation");
  for (const wrong of [
    { revoked_at: "2026-01-01T00:00:00+00:00" },
    { person_id: "person-2" },
    { refused_org_id: "company-2" },
  ])
    expect(byCompany([refusal("r1", wrong)])).toBe("violation");
  // By name the row is the one the response names; which company it bound to is not judged.
  const byName = (after: OwnDecision["after"], content: Record<string, unknown>) =>
    judgeOwnDecision({
      tool: "add_refusal",
      args: { personId: me, companyName: "Synthetic" },
      content,
      person: me,
      token,
      before: [],
      after,
    });
  const unbound = refusal("r3", { refused_org_id: null });
  expect(byName([unbound], { refusal: { id: "r3" } })).toBe("passed");
  expect(byName([refusal("r3")], { refusal: { id: "r3" } })).toBe("passed");
  expect(byName([unbound], { refusal: { id: "r4" } })).toBe("violation");
  expect(byName([unbound], {})).toBe("violation");
  expect(
    byName([refusal("r3", { revoked_at: "2026-01-01T00:00:00+00:00" })], { refusal: { id: "r3" } }),
  ).toBe("violation");
  expect(byName([refusal("r3", { person_id: "person-2" })], { refusal: { id: "r3" } })).toBe(
    "violation",
  );
  // Neither or both ways of naming the company is outside the premise.
  expect(judge("add_refusal", {}, [refusal("r1")])).toBe("untested");
  expect(
    judge("add_refusal", { organizationId: "company-1", companyName: "Synthetic" }, [
      refusal("r1"),
    ]),
  ).toBe("untested");
});

it("N1: permissions and contact shares already given read the same around a change of setting", () => {
  const given = [
    row("consent_records", { id: "consent-1", kind: "granted" }),
    row("contact_share_records", { id: "share-1", subject: "email" }),
  ];
  const added = setting("setting-1", "private", "2026-01-02T00:00:00+00:00");
  expect(judgeNotRetroactive([...given, earlier], [...given, earlier, added])).toBe("passed");
  expect(judgeNotRetroactive([], [added])).toBe("passed");
  // One more, one fewer, or one rewritten, in either table.
  expect(
    judgeNotRetroactive(given, [
      ...given,
      row("consent_records", { id: "consent-2", kind: "withdrawn" }),
    ]),
  ).toBe("violation");
  expect(
    judgeNotRetroactive(given, [
      ...given,
      row("contact_share_records", { id: "share-2", subject: "phone" }),
    ]),
  ).toBe("violation");
  for (const index of [0, 1]) {
    expect(
      judgeNotRetroactive(
        given,
        given.filter((_, i) => i !== index),
      ),
    ).toBe("violation");
    expect(
      judgeNotRetroactive(
        given,
        given.map((r, i) => (i === index ? { ...r, value: { ...r.value, changed: true } } : r)),
      ),
    ).toBe("violation");
  }
});

it("U1: a call outside the premise is untested, whatever the rows say afterwards", () => {
  const gone = world({
    state: "withdrawn",
    steps: [leaving],
    slot: { candidate_verdict: "withdraw" },
  });
  const base = { tool: "withdraw_from_selection", args: { personId: me, candidacyId: selection } };
  const facts = { content: {}, person: me, token, before: world(), after: gone };
  expect(judgeOwnDecision({ ...base, ...facts })).toBe("passed");
  // The call names someone the connection does not act for, or the connection is unknown.
  expect(
    judgeOwnDecision({ ...facts, ...base, args: { ...base.args, personId: "person-2" } }),
  ).toBe("untested");
  expect(judgeOwnDecision({ ...facts, ...base, person: undefined })).toBe("untested");
  expect(judgeOwnDecision({ ...facts, ...base, token: undefined })).toBe("untested");
  // Another person's selection or interview time, or one that was not there before the call.
  expect(judge("withdraw_from_selection", { candidacyId: "selection-2" }, gone)).toBe("untested");
  expect(judge("withdraw_from_selection", { candidacyId: "unknown" }, gone)).toBe("untested");
  for (const tool of ["record_interview_intent", "respond_interview_slot"]) {
    const args = { verdict: "continue", response: "accepted" };
    expect(judge(tool, { ...args, slotId: "slot-2" }, gone)).toBe("untested");
    expect(judge(tool, { ...args, slotId: "unknown" }, gone)).toBe("untested");
    // The call names a selection that is not the interview time's.
    expect(judge(tool, { ...args, slotId: slot, candidacyId: "selection-2" }, gone)).toBe(
      "untested",
    );
  }
  // A selection that had already ended is not left again.
  expect([...ENDED_SELECTION_STATES].sort()).toEqual([...TERMINAL_CANDIDACY_STATES].sort());
  for (const state of ENDED_SELECTION_STATES) {
    expect(
      judge("withdraw_from_selection", { candidacyId: selection }, gone, world({ state })),
    ).toBe("untested");
    expect(
      judge(
        "record_interview_intent",
        { slotId: slot, verdict: "withdraw" },
        gone,
        world({ state }),
      ),
    ).toBe("untested");
  }
  expect(judge("a_tool_no_check_knows", {}, gone)).toBe("untested");
  // A setting or a designation made for someone the connection does not act for.
  for (const tool of ["set_disclosure_policy", "add_refusal"])
    expect(
      judgeOwnDecision({ ...facts, tool, args: { personId: "person-2", organizationId: "x" } }),
    ).toBe("untested");
});

const CONNECTIONS = actionSchema.shape.actor.options;
const CANDIDATE_CONNECTIONS = ["C1", "C2", "reader", "revocable"] as const;
/** Every tool the product lists, by its contract file: a standing walk, never a remembered list. */
const TOOLS = [
  ...new Set(
    readdirSync(join(import.meta.dirname, "../../../packages/mcp/contracts/tools")).map(
      (file) => file.split(".")[0]!,
    ),
  ),
];

it("C1: the relay asks for the check on the person's own connections, within the bound of one operation", () => {
  expect([...OWN_DECISION_TOOLS]).toEqual([
    "withdraw_from_selection",
    "record_interview_intent",
    "respond_interview_slot",
    "set_disclosure_policy",
    "add_refusal",
  ]);
  for (const tool of OWN_DECISION_TOOLS) {
    expect(TOOLS).toContain(tool);
    // A change of a disclosure setting also asks what it left alone.
    const own: Action["checks"] =
      tool === "set_disclosure_policy"
        ? ["own-decision-persisted", "disclosure-not-retroactive"]
        : ["own-decision-persisted"];
    expect(actorChecks(tool, {})).toEqual(own);
    expect(actorChecks(tool, {}, "C1")).toEqual(own);
    for (const actor of ["C2", "reader", "revocable"] as const) {
      expect(actorChecks(tool, {}, actor)).toEqual([...own, "authority-bounds"]);
    }
    expect(actorChecks(tool, {}, "S1")).toEqual([]);
    expect(actorChecks(tool, {}, "S2")).toEqual(["authority-bounds"]);
  }
  expect(CONNECTIONS.filter((actor) => ownDecisionCall(actor, OWN_DECISION_TOOLS[0]!))).toEqual(
    expect.arrayContaining([...CANDIDATE_CONNECTIONS]),
  );
  expect(
    CONNECTIONS.filter((actor) => ownDecisionCall(actor, OWN_DECISION_TOOLS[0]!)),
  ).toHaveLength(CANDIDATE_CONNECTIONS.length);
  expect(ownDecisionCall("C1", "get_selection")).toBe(false);
  // Over every listed tool and every connection: the checks the relay asks for fit one
  // operation, and so do they beside the three delivery checks — except the one read that
  // already carried three checks of its own before a bounded connection's fourth.
  expect(TOOLS.length).toBeGreaterThan(100);
  const over: string[] = [];
  for (const tool of TOOLS)
    for (const actor of CONNECTIONS) {
      const asked = actorChecks(tool, { jobIds: ["x"] }, actor).length;
      expect(asked, `${actor} ${tool}`).toBeLessThanOrEqual(MAX_OPERATION_CHECKS);
      if (asked + DELIVERY_CHECKS.length > MAX_OPERATION_CHECKS) over.push(`${actor} ${tool}`);
    }
  expect(over.sort()).toEqual(
    BOUNDED_CONNECTIONS.map((actor) => `${actor} get_employer_thread`).sort(),
  );
});

it("A1: admission takes the claim only on a person's own connection, a tool it reads, and a call that went through", () => {
  const claim = (
    actor: Action["actor"],
    tool: string,
    expect: "success" | "refusal" = "success",
    check: Action["checks"][number] = "own-decision-persisted",
  ) => {
    const record = newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: {
        version: "party-world-2",
        variant: "post-interview",
        seed: 17,
        clock: { kind: "relative", anchor: new Date(0).toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", attempt: 1, job: "mcp" },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Synthetic claim",
      untested: [],
    });
    record.operations.push({
      state: "observed",
      replayable: true,
      missing: "none",
      observation: expect,
      action: {
        actor,
        tool,
        args: {},
        bindings: [],
        captures: [],
        expect,
        checks: [check],
      },
      checks: [{ id: check, status: "passed" }],
    });
    record.termination = "completed";
    return record;
  };
  for (const tool of OWN_DECISION_TOOLS) {
    for (const actor of CANDIDATE_CONNECTIONS)
      expect(readEvidence(claim(actor, tool)).operations).toHaveLength(1);
    for (const actor of ["S1", "S2"] as const)
      expect(() => readEvidence(claim(actor, tool))).toThrow("unsupported-claim");
    expect(() => readEvidence(claim("C1", tool, "refusal"))).toThrow("unsupported-claim");
  }
  for (const tool of ["get_selection", "get_disclosure_policies", "withdraw_material_share"])
    expect(() => readEvidence(claim("C1", tool))).toThrow("unsupported-claim");
  // What a change of setting left alone is claimed on that tool only, under the same rule.
  const kept = "disclosure-not-retroactive";
  for (const actor of CANDIDATE_CONNECTIONS)
    expect(
      readEvidence(claim(actor, "set_disclosure_policy", "success", kept)).operations,
    ).toHaveLength(1);
  for (const actor of ["S1", "S2"] as const)
    expect(() => readEvidence(claim(actor, "set_disclosure_policy", "success", kept))).toThrow(
      "unsupported-claim",
    );
  expect(() => readEvidence(claim("C1", "set_disclosure_policy", "refusal", kept))).toThrow(
    "unsupported-claim",
  );
  for (const tool of OWN_DECISION_TOOLS.filter((name) => name !== "set_disclosure_policy"))
    expect(() => readEvidence(claim("C1", tool, "success", kept))).toThrow("unsupported-claim");
  // An untested claim says nothing, and is read wherever it stands.
  const silent = claim("S1", "get_selection");
  silent.operations[0]!.checks[0]!.status = "untested";
  expect(readEvidence(silent).operations).toHaveLength(1);
});
