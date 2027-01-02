import { createHmac } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { StaffSession } from "../staff-session.server";
import { consentDecision, declinedActs, signConsentScreen } from "./consent-form.server";
import { CONSENT_ACT_FIELD } from "./consent-tier";

const SECRET = "consent-form-test-secret";
const CANDIDATE = { personId: "person-1" };
const STAFF: StaffSession = {
  personId: "person-2",
  organizationId: "organization-1",
  authUserId: "user-2",
  email: "taro@example.com",
  twoFactorEnabled: false,
  ssoAuthenticated: false,
  requirePasswordChange: false,
};

/**
 * The query the authorization server signs for the consent page: the pairs
 * sorted by key and then by value, HMAC-SHA256, standard base64. The decision
 * under test verifies it with the library's own verifier, so a change to that
 * form fails here.
 */
function signedQuery(scopes: readonly string[]): string {
  const now = Date.now();
  const params = new URLSearchParams({
    client_id: "client-1",
    redirect_uri: "https://client.example/callback",
    response_type: "code",
    scope: scopes.join(" "),
    state: "state-1",
    exp: String(Math.floor(now / 1000) + 600),
    ba_iat: String(now),
  });
  for (const name of [...new Set([...params.keys(), "ba_param"])].sort()) {
    params.append("ba_param", name);
  }
  const canonical = new URLSearchParams(
    [...params.entries()].sort(([keyA, valueA], [keyB, valueB]) =>
      keyA < keyB ? -1 : keyA > keyB ? 1 : valueA < valueB ? -1 : valueA > valueB ? 1 : 0,
    ),
  ).toString();
  params.set("sig", createHmac("sha256", SECRET).update(canonical, "utf8").digest("base64"));
  return params.toString();
}

type Actor = typeof CANDIDATE | StaffSession;

/** The form the card posts: the pressed button, the signed request, the screen, and the switch when it is on. */
function form(
  actor: Actor,
  scopes: readonly string[],
  fields: Record<string, string> = {},
  seat?: "full" | "evaluator",
): FormData {
  const query = signedQuery(scopes);
  const body = new FormData();
  body.set("_action", "accept");
  body.set("oauth_query", query);
  body.set(
    "screen",
    signConsentScreen(SECRET, actor, query, "organizationId" in actor ? (seat ?? "full") : seat),
  );
  if (seat === "evaluator") body.set("consent_seat", "evaluator");
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  return body;
}

const granted = async (body: FormData, actor: Actor = CANDIDATE) => {
  const decision = await consentDecision(body, SECRET, actor);
  return decision?.accept === true ? decision.scope?.split(" ") : decision;
};

const MIXED = ["profile:read", "profile:write", "search:read", "intent:write", "offline_access"];

describe("what an approval grants", () => {
  it("grants the views alone when the switch is off: a cleared switch sends no field", async () => {
    expect(await granted(form(CANDIDATE, MIXED))).toEqual([
      "profile:read",
      "search:read",
      "offline_access",
    ]);
  });

  it("grants the whole request when the switch is on", async () => {
    expect(await granted(form(CANDIDATE, MIXED, { [CONSENT_ACT_FIELD]: "on" }))).toEqual(MIXED);
  });

  it("keeps identity and renewal with the views, and a read a module added", async () => {
    const request = ["openid", "email", "test_ee:read", "test_ee:write", "offline_access"];
    expect(await granted(form(CANDIDATE, request))).toEqual([
      "openid",
      "email",
      "test_ee:read",
      "offline_access",
    ]);
  });

  it.each([
    [["profile:read", "search:read", "offline_access"]],
    [["profile:write", "offline_access"]],
    [["openid", "offline_access"]],
  ])(
    "grants the whole request %j, which offers no switch, and refuses such a request that carries the field",
    async (scopes) => {
      expect(await granted(form(CANDIDATE, scopes))).toEqual(scopes);
      expect(await granted(form(CANDIDATE, scopes, { [CONSENT_ACT_FIELD]: "on" }))).toBeNull();
    },
  );

  it("never grants a write without the field and never grants more than the request", async () => {
    const vocabulary = [
      "profile:read",
      "profile:write",
      "intent:write",
      "search:read",
      "test_ee:read",
      "test_ee:write",
      "openid",
      "offline_access",
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(vocabulary, { minLength: 1 }),
        fc.boolean(),
        async (scopes, on) => {
          const mixed =
            scopes.some((scope) => scope.endsWith(":read")) &&
            scopes.some((scope) => scope.endsWith(":write"));
          const fields: Record<string, string> = on ? { [CONSENT_ACT_FIELD]: "on" } : {};
          const result = await granted(form(CANDIDATE, scopes, fields));
          if (on && !mixed) {
            expect(result).toBeNull();
            return;
          }
          const expected =
            mixed && !on ? scopes.filter((scope) => !scope.endsWith(":write")) : scopes;
          expect(result).toEqual(expected);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("a refusal grants nothing, with the switch on or off", async () => {
    const answers: Record<string, string>[] = [{}, { [CONSENT_ACT_FIELD]: "on" }];
    for (const fields of answers) {
      const decision = await consentDecision(
        form(CANDIDATE, MIXED, { ...fields, _action: "deny" }),
        SECRET,
        CANDIDATE,
      );
      expect(decision).toEqual({ accept: false, oauth_query: expect.any(String) });
    }
  });
});

describe("a form the card did not draw is refused", () => {
  it.each([
    ["the switch with another value", { [CONSENT_ACT_FIELD]: "off" }],
    ["the switch with an empty value", { [CONSENT_ACT_FIELD]: "" }],
    ["the choice field of the earlier form", { tier: "read" }],
    ["a field the form does not have", { scope: "profile:write" }],
  ])("%s", async (_name, fields) => {
    expect(await consentDecision(form(CANDIDATE, MIXED, fields), SECRET, CANDIDATE)).toBeNull();
  });

  it("the switch sent twice", async () => {
    const body = form(CANDIDATE, MIXED, { [CONSENT_ACT_FIELD]: "on" });
    body.append(CONSENT_ACT_FIELD, "on");
    expect(await consentDecision(body, SECRET, CANDIDATE)).toBeNull();
  });

  it("a screen signed for another person or another request", async () => {
    const other = form({ personId: "person-9" }, MIXED, { [CONSENT_ACT_FIELD]: "on" });
    expect(await consentDecision(other, SECRET, CANDIDATE)).toBeNull();
    const body = form(CANDIDATE, MIXED, { [CONSENT_ACT_FIELD]: "on" });
    body.set("oauth_query", signedQuery(["profile:read"]));
    expect(await consentDecision(body, SECRET, CANDIDATE)).toBeNull();
  });
});

describe("the hiring team and the evaluator seat", () => {
  const ASK = [
    "posting:read",
    "posting:write",
    "evaluation:read",
    "evaluation:write",
    "material:write",
    "offline_access",
  ];

  it("a staff member's switch decides the same way", async () => {
    expect(await granted(form(STAFF, ASK), STAFF)).toEqual([
      "posting:read",
      "evaluation:read",
      "offline_access",
    ]);
    expect(await granted(form(STAFF, ASK, { [CONSENT_ACT_FIELD]: "on" }), STAFF)).toEqual(ASK);
  });

  it("the evaluator's form grants only what that seat can use, and its switch removes the seat's acts", async () => {
    expect(
      await granted(form(STAFF, ASK, { [CONSENT_ACT_FIELD]: "on" }, "evaluator"), STAFF),
    ).toEqual(["evaluation:read", "evaluation:write", "material:write", "offline_access"]);
    expect(await granted(form(STAFF, ASK, {}, "evaluator"), STAFF)).toEqual([
      "evaluation:read",
      "offline_access",
    ]);
  });

  it("an evaluator whose request holds none of the seat's views is offered no switch", async () => {
    const ask = ["posting:read", "evaluation:write", "offline_access"];
    expect(await granted(form(STAFF, ask, {}, "evaluator"), STAFF)).toEqual([
      "evaluation:write",
      "offline_access",
    ]);
    expect(
      await granted(form(STAFF, ask, { [CONSENT_ACT_FIELD]: "on" }, "evaluator"), STAFF),
    ).toBeNull();
  });

  it("a candidate cannot post the evaluator's form", async () => {
    const body = form(CANDIDATE, MIXED, { consent_seat: "evaluator" });
    expect(await consentDecision(body, SECRET, CANDIDATE)).toBeNull();
  });
});

describe("the screen that left the acts out, for the page that answers a failed decision", () => {
  const screen = signConsentScreen(SECRET, CANDIDATE, "query");
  const posted = (fields: Record<string, string>) => {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.set(name, value);
    return body;
  };

  it("is the posted screen when the approval carried no switch", () => {
    expect(screen).toHaveLength(43);
    expect(declinedActs(posted({ _action: "accept", screen }))).toBe(screen);
  });

  it("is none when the switch was on, when the person refused, or when the screen is not a signature", () => {
    expect(
      declinedActs(posted({ _action: "accept", screen, [CONSENT_ACT_FIELD]: "on" })),
    ).toBeNull();
    expect(declinedActs(posted({ _action: "deny", screen }))).toBeNull();
    expect(declinedActs(posted({ _action: "accept", screen: "short" }))).toBeNull();
    expect(declinedActs(posted({ _action: "accept" }))).toBeNull();
  });
});
