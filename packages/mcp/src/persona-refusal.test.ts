import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineTool,
  NO_SUBJECT,
  personaRefusal,
  type ToolCredential,
  withBoundPerson,
} from "./tool";
import { requestEvaluationTool } from "./evaluation-request-tools";
import { matchTool } from "./tools";

const BOUND = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
// Ids with letters in them: an all-digit id has one spelling.
const BOUND_HEX = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER_HEX = "ffffffff-eeee-4ddd-8ccc-bbbbbbbbbbbb";

function credential(overrides: Partial<ToolCredential> = {}): ToolCredential {
  return { scopes: ["search:read"], personId: null, realm: "employer", ...overrides };
}

/** A `binding: "required"` stand-in — `match` alone cannot exercise that arm. */
const requiredSubjectTool = defineTool({
  kind: "read",
  scope: "application",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  name: "dummy_required_subject",
  title: "Dummy required-subject read",
  description: "A read whose subject person must be the bound persona.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { personId: z.uuid() },
  outputSchema: { ok: z.boolean() },
  handler: async () => ({ ok: true }),
});

const subjectlessTool = defineTool({
  kind: "read",
  scope: "search",
  realm: "both",
  subject: NO_SUBJECT,
  name: "dummy_subjectless",
  title: "Dummy subjectless read",
  description: "A read with no acting person in its input.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { query: z.string() },
  outputSchema: { ok: z.boolean() },
  handler: async () => ({ ok: true }),
});

describe("personaRefusal", () => {
  it("passes a bound credential acting as its OWN person", () => {
    expect(
      personaRefusal(matchTool, { personId: BOUND }, credential({ personId: BOUND })),
    ).toBeUndefined();
  });

  it("refuses a bound credential naming ANYONE else, on an ifBound tool", () => {
    expect(personaRefusal(matchTool, { personId: OTHER }, credential({ personId: BOUND }))).toEqual(
      {
        code: "forbidden",
        reason: "persona_mismatch",
      },
    );
  });

  it("stays silent when the input carries no subject at all (the tool's other arm)", () => {
    // `match`'s jobId direction: the input names no person, so the persona
    // axis has nothing to compare and the call proceeds to whatever guard owns
    // that arm. A refusal here would answer on the wrong axis.
    expect(
      personaRefusal(matchTool, { jobId: OTHER }, credential({ personId: BOUND })),
    ).toBeUndefined();
  });

  it("leaves an UNBOUND credential alone on an ifBound tool", () => {
    // `ifBound` asks an unbound key nothing about the person it names; whether
    // the key may take this arm at all is the arm guard's question.
    expect(personaRefusal(matchTool, { personId: OTHER }, credential())).toBeUndefined();
  });

  it("refuses an unbound explicit-scope credential on a binding: required tool", () => {
    expect(
      personaRefusal(
        requiredSubjectTool,
        { personId: OTHER },
        credential({ scopes: ["application:read"] }),
      ),
    ).toEqual({
      code: "forbidden",
      reason: "binding_required",
      details: { requiredScope: "application:read" },
    });
  });

  it("refuses an unbound sole-element wildcard on a binding: required tool the same way", () => {
    expect(
      personaRefusal(requiredSubjectTool, { personId: OTHER }, credential({ scopes: ["*"] })),
    ).toEqual({
      code: "forbidden",
      reason: "binding_required",
      details: { requiredScope: "application:read" },
    });
  });

  it("still holds a BOUND credential to its persona on a binding: required tool", () => {
    expect(
      personaRefusal(
        requiredSubjectTool,
        { personId: OTHER },
        credential({ scopes: ["application:read"], personId: BOUND }),
      ),
    ).toEqual({
      code: "forbidden",
      reason: "persona_mismatch",
    });
  });

  // A uuid is the same id in either case; the credential's side is always the
  // row's lower case. One row per declaration that compares at all.
  it.each([
    ["ifBound", matchTool, "personId", "search:read"],
    ["required", requiredSubjectTool, "personId", "application:read"],
    ["ifBoundElseMember", requestEvaluationTool, "requesterPersonId", "evaluation:write"],
  ] as const)(
    "reads a bound credential's own id in upper case as its own person, on a binding: %s tool",
    (_binding, tool, field, requiredScope) => {
      const bound = credential({ scopes: [requiredScope], personId: BOUND_HEX });
      expect(personaRefusal(tool, { [field]: BOUND_HEX.toUpperCase() }, bound)).toBeUndefined();
      // The spelling never makes another person the bound one.
      for (const other of [OTHER_HEX, OTHER_HEX.toUpperCase()]) {
        expect(personaRefusal(tool, { [field]: other }, bound)).toEqual({
          code: "forbidden",
          reason: "persona_mismatch",
        });
      }
    },
  );

  it("skips the check only on an explicit binding: none", () => {
    expect(
      personaRefusal(subjectlessTool, { query: "anything" }, credential({ personId: BOUND })),
    ).toBeUndefined();
  });

  it("fails CLOSED with `internal` on a declaration that is absent or unrecognized", () => {
    // The ways around the types: a cast, a JS caller, a dynamically built
    // definition. `internal` and not `forbidden` — reaching it is a server
    // bug, not a grant an operator forgot to make.
    for (const subject of [undefined, {}, { binding: "ifbound" }]) {
      expect(
        personaRefusal(
          { ...matchTool, subject } as unknown as typeof matchTool,
          { personId: OTHER },
          credential({ personId: BOUND }),
        ),
      ).toEqual({ code: "internal" });
    }
  });

  it("returns undefined on ifBoundElseMember — the roster arm is NOT this function's to answer", () => {
    // Deliberately not a refusal: an unbound key on a fenced tool is undecided
    // HERE, and `subjectMembershipRefusal` decides it. A caller that treats
    // `undefined` as "allowed" without also calling that one serves the
    // unfenced behavior — which is why this pins the seam rather than leaving
    // it to be inferred from the absence of a branch.
    expect(requestEvaluationTool.subject.binding).toBe("ifBoundElseMember");
    expect(personaRefusal(requestEvaluationTool, { requesterPersonId: OTHER }, credential())).toBe(
      undefined,
    );
    // The bound arm, by contrast, IS fully decided here — the fence never sees
    // a bound credential, so this function is the whole answer for one.
    expect(
      personaRefusal(
        requestEvaluationTool,
        { requesterPersonId: OTHER },
        credential({ personId: BOUND }),
      ),
    ).toEqual({
      code: "forbidden",
      reason: "persona_mismatch",
    });
  });
});

describe("withBoundPerson", () => {
  const bound = credential({ personId: BOUND, realm: "candidate" });

  it("writes the bound person into the subject field a call left out", () => {
    expect(withBoundPerson(requiredSubjectTool, {}, bound)).toEqual({ personId: BOUND });
    expect(
      withBoundPerson(requestEvaluationTool, { jobId: OTHER }, credential({ personId: BOUND })),
    ).toEqual({ jobId: OTHER, requesterPersonId: BOUND });
  });

  it("hands back the same input when there is nothing to fill", () => {
    const named = { personId: OTHER };
    // A person the call names is the persona check's to judge, never replaced.
    expect(withBoundPerson(requiredSubjectTool, named, bound)).toBe(named);
    // An unbound credential acts for nobody.
    const empty = {};
    expect(withBoundPerson(requiredSubjectTool, empty, credential())).toBe(empty);
    // No subject, no field: declared, absent or unrecognized.
    expect(withBoundPerson(subjectlessTool, empty, bound)).toBe(empty);
    for (const subject of [undefined, {}, { binding: "ifbound", field: "personId" }]) {
      expect(withBoundPerson({ subject } as unknown as typeof matchTool, empty, bound)).toBe(empty);
    }
  });

  it("match: a candidate connection with neither id asks for the bound person's own matches", () => {
    expect(withBoundPerson(matchTool, { limit: 5 }, bound)).toEqual({ limit: 5, personId: BOUND });
  });

  it("match: an employer connection with neither id keeps the input error it has today", () => {
    const staff = credential({ personId: BOUND, realm: "employer" });
    const input = {};
    expect(withBoundPerson(matchTool, input, staff)).toBe(input);
    expect(() => matchTool.refineInput?.(withBoundPerson(matchTool, input, staff))).toThrow(
      /exactly one of personId or jobId/i,
    );
  });

  it("match: a call that names a job is left as it is on both faces", () => {
    const input = { jobId: OTHER };
    expect(withBoundPerson(matchTool, input, bound)).toBe(input);
    expect(withBoundPerson(matchTool, input, credential({ personId: BOUND }))).toBe(input);
  });
});
