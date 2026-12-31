import {
  CandidacyNotActiveError,
  CandidacyRefusedError,
  CandidateRefusalRefusedError,
  ConfirmedSlotConflictError,
  EmploymentConflictError,
  EvaluationRequestRefusedError,
  InterviewSlotContactInvalidError,
  InterviewSlotDateOrderError,
  InterviewSlotDeclinedError,
  InterviewSlotInPastError,
  InterviewSlotNotConfirmedError,
  InterviewSlotNoteNotAllowedError,
  InterviewSlotNotFoundError,
  InvalidCandidacyTransitionError,
  InvalidCursorError,
  InvalidInterviewSlotTransitionError,
  JobPostingNotPublishableError,
  JobPostingVersionConflictError,
  MessagingRefusedError,
  OccupationUnknownError,
  ProfileVersionConflictError,
} from "@matchwire/db";
import { QueryEmbeddingUnavailableError } from "@matchwire/rag";
import { describe, expect, it } from "vitest";
import {
  TOOL_ERROR_CODES,
  toolErrorEnvelopeOf,
  toolErrorEnvelopeSchema,
  toolErrorPayloadFromDbError,
} from "./tool-error";

/**
 * The single db-typed-error → envelope table. Each case asserts the mapping;
 * `expectParseable` also parses the payload through the exported
 * `toolErrorEnvelopeSchema` — the wire contract external agents branch on.
 */

function expectParseable(payload: ReturnType<typeof toolErrorPayloadFromDbError>) {
  expect(payload).toBeDefined();
  expect(() => toolErrorEnvelopeSchema.parse({ error: payload })).not.toThrow();
  return payload as NonNullable<typeof payload>;
}

describe("toolErrorPayloadFromDbError", () => {
  it("version conflicts carry expected + latest under version_conflict", () => {
    for (const error of [
      new JobPostingVersionConflictError(3, 5),
      new ProfileVersionConflictError(3, 5),
    ]) {
      const payload = expectParseable(toolErrorPayloadFromDbError(error));
      expect(payload).toEqual({
        code: "version_conflict",
        details: { expectedVersion: 3, latestVersion: 5 },
      });
    }
  });

  it("reason-carrying refusal classes pass their discriminator verbatim", () => {
    expect(
      toolErrorPayloadFromDbError(new CandidacyRefusedError("candidacy_not_found", "gone")),
    ).toEqual({ code: "refused", reason: "candidacy_not_found" });
    expect(toolErrorPayloadFromDbError(new MessagingRefusedError("not_participant"))).toEqual({
      code: "refused",
      reason: "not_participant",
    });
  });

  it("terminal-candidacy scheduling carries its state", () => {
    expect(toolErrorPayloadFromDbError(new CandidacyNotActiveError("declined"))).toEqual({
      code: "refused",
      reason: "candidacy_not_active",
      details: { state: "declined" },
    });
  });

  it("invalid transitions carry from/to under their fixed slugs", () => {
    expect(
      toolErrorPayloadFromDbError(new InvalidCandidacyTransitionError("applied", "converted")),
    ).toEqual({
      code: "refused",
      reason: "invalid_candidacy_transition",
      details: { from: "applied", to: "converted" },
    });
    expect(
      toolErrorPayloadFromDbError(
        new InvalidInterviewSlotTransitionError("cancelled", "confirmed"),
      ),
    ).toEqual({
      code: "refused",
      reason: "invalid_interview_slot_transition",
      details: { from: "cancelled", to: "confirmed" },
    });
  });

  it("fixed-slug classes map per the spec table", () => {
    expect(
      toolErrorPayloadFromDbError(
        new ConfirmedSlotConflictError("33333333-3333-4333-8333-333333333333"),
      ),
    ).toEqual({
      code: "refused",
      reason: "confirmed_slot_conflict",
      details: { confirmedSlotId: "33333333-3333-4333-8333-333333333333" },
    });
    expect(toolErrorPayloadFromDbError(new InterviewSlotDeclinedError())).toEqual({
      code: "refused",
      reason: "interview_slot_declined",
    });
    // The person's cancel on a proposed slot passes its own discriminator;
    // the words-on-accepted refusal names the slot on the wire (the class's
    // slug is the interest note's twin).
    expect(toolErrorPayloadFromDbError(new InterviewSlotNotConfirmedError())).toEqual({
      code: "refused",
      reason: "interview_slot_not_confirmed",
    });
    expect(toolErrorPayloadFromDbError(new InterviewSlotNoteNotAllowedError())).toEqual({
      code: "refused",
      reason: "interview_slot_note_not_allowed",
    });
    expect(toolErrorPayloadFromDbError(new EmploymentConflictError())).toEqual({
      code: "refused",
      reason: "employment_conflict",
    });
    expect(toolErrorPayloadFromDbError(new InterviewSlotDateOrderError())).toEqual({
      code: "refused",
      reason: "interview_slot_date_order",
    });
    expect(toolErrorPayloadFromDbError(new InterviewSlotInPastError())).toEqual({
      code: "refused",
      reason: "interview_slot_in_past",
    });
    expect(toolErrorPayloadFromDbError(new InterviewSlotContactInvalidError())).toEqual({
      code: "refused",
      reason: "interview_slot_contact_invalid",
    });
    expect(toolErrorPayloadFromDbError(new JobPostingNotPublishableError(["wage"]))).toEqual({
      code: "refused",
      reason: "not_publishable",
      details: { unmetItems: ["wage"] },
    });
    expect(toolErrorPayloadFromDbError(new InvalidCursorError())).toEqual({
      code: "refused",
      reason: "invalid_cursor",
    });
  });

  it("maps request_not_found to not_found without an oracle and preserves other evaluation-request refusal reasons", () => {
    expect(
      toolErrorPayloadFromDbError(new EvaluationRequestRefusedError("request_not_found")),
    ).toEqual({ code: "not_found" });
    for (const reason of [
      "job_not_found",
      "evaluator_not_member",
      "person_not_found",
      "not_requester",
      "already_canceled",
    ] as const) {
      const payload = expectParseable(
        toolErrorPayloadFromDbError(new EvaluationRequestRefusedError(reason)),
      );
      expect(payload).toEqual({ code: "refused", reason });
    }
  });

  it("relays both employer exclusion refusal reasons verbatim", () => {
    // Neither reason is an oracle: org identity is public (the directory
    // lists it) and the bound subject makes person_not_found a caller-state
    // fact — so both keep their discriminator, the EvaluationRequest posture.
    for (const reason of ["person_not_found", "refused_org_not_found"] as const) {
      const payload = expectParseable(
        toolErrorPayloadFromDbError(new CandidateRefusalRefusedError(reason, "message")),
      );
      expect(payload).toEqual({ code: "refused", reason });
    }
  });

  it("slot-not-found is not_found; embedding outage is unavailable", () => {
    expect(toolErrorPayloadFromDbError(new InterviewSlotNotFoundError())).toEqual({
      code: "not_found",
    });
    expect(
      toolErrorPayloadFromDbError(new QueryEmbeddingUnavailableError(new Error("boom"))),
    ).toEqual({ code: "unavailable" });
  });

  it("an unknown error maps to undefined — the wrapper's safety valve owns the fallback", () => {
    expect(toolErrorPayloadFromDbError(new Error("mystery"))).toBeUndefined();
    expect(toolErrorPayloadFromDbError("not even an Error")).toBeUndefined();
  });
});

describe("forbidden code is additive", () => {
  it("the envelope parses every forbidden reason with details.requiredScope", () => {
    for (const reason of ["insufficient_scope", "persona_mismatch", "binding_required"]) {
      expect(() =>
        toolErrorEnvelopeSchema.parse({
          error: { code: "forbidden", reason, details: { requiredScope: "search:read" } },
        }),
      ).not.toThrow();
    }
  });

  it("retains the existing vocabulary and appends forbidden", () => {
    expect(TOOL_ERROR_CODES).toEqual([
      "version_conflict",
      "not_found",
      "refused",
      "forbidden",
      "unavailable",
      "internal",
    ]);
  });
});

describe("the occupation row check", () => {
  it("maps OccupationUnknownError to refused/occupation_unknown carrying the caller's numbers", () => {
    const ids = ["00000000-0000-4000-8000-00000000c0de", "00000000-0000-4000-8000-00000000c0df"];
    expect(toolErrorPayloadFromDbError(new OccupationUnknownError(ids))).toEqual({
      code: "refused",
      reason: "occupation_unknown",
      details: { ids },
    });
  });
});

describe("toolErrorEnvelopeOf — the envelope rides the last content block", () => {
  const envelope = { error: { code: "forbidden", reason: "insufficient_scope" } } as const;
  const text = (value: string) => ({ type: "text", text: value });

  it("reads the envelope off a refusal: prose first, the envelope's JSON last", () => {
    const refusal = {
      isError: true,
      content: [text("the prose"), text(JSON.stringify(envelope, null, 2))],
    };
    expect(toolErrorEnvelopeOf(refusal)).toEqual(envelope);
  });

  it("hands back the block's own JSON, a key outside the schema included", () => {
    const sent = { error: { code: "refused", reason: "x", leaked: "kept" } };
    const refusal = { isError: true, content: [text("the prose"), text(JSON.stringify(sent))] };
    expect(toolErrorEnvelopeOf(refusal)).toEqual(sent);
  });

  it.each([
    ["a success", { content: [text(JSON.stringify(envelope))], structuredContent: { ok: true } }],
    [
      "an error the wrapper did not write (the SDK's input-validation text)",
      { isError: true, content: [text("Input validation error: Invalid arguments")] },
    ],
    ["an error whose last block is not JSON", { isError: true, content: [text("{ not json")] }],
    [
      "an error whose last block is JSON but not the envelope",
      { isError: true, content: [text(JSON.stringify({ error: { code: "teapot" } }))] },
    ],
    ["an error with no content at all", { isError: true, content: [] }],
    [
      "an error carrying the envelope only as structuredContent",
      { isError: true, content: [text("the prose")], structuredContent: envelope },
    ],
    ["a value that is not a result", "refused"],
  ])("answers undefined for %s", (_case, result) => {
    expect(toolErrorEnvelopeOf(result)).toBeUndefined();
  });
});
