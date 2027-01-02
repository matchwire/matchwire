import {
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  CORE_EVALUATOR_SEAT_OAUTH_SCOPES,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { enTestInstance } from "../i18n/test-instance";
import en from "../locales/en/auth.json";
import { CANDIDATE_CONSENT_GROUPS } from "./candidate-consent-groups";
import { describeGrant, type Seat } from "./oauth-permissions";
import { STAFF_CONSENT_GROUPS } from "./staff-consent-groups";

const i18n = enTestInstance();
const lines = (seat: Seat, granted: readonly string[], added: Record<string, string> = {}) =>
  describeGrant(seat, granted, added, (key) => i18n.t(`auth:${key}`)).permissions;

const key = (scope: string) => scope.replace(":", "_") as keyof typeof en.oauthConsent.scope;

describe("the lines Settings › AI agents lists under a connection", () => {
  it("are the full line of every permission a candidate's grant holds, by area, then the renewal line", () => {
    const granted = [...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"];
    const scopes: Record<string, string> = en.oauthConsent.scope;
    expect(lines("candidate", granted)).toEqual([
      ...CANDIDATE_CONSENT_GROUPS.flatMap((group) =>
        group.scopes.map((scope) => scopes[key(scope)]),
      ),
      en.oauthConsent.scope.offline_access,
    ]);
    expect(lines("candidate", granted)).toHaveLength(17);
  });

  it("are the full line of every permission a staff member's grant holds, by area, then the renewal line", () => {
    const granted = [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"];
    const scopes: Record<string, string> = en.orgOauthConsent.scope;
    expect(lines("full", granted)).toEqual([
      ...STAFF_CONSENT_GROUPS.flatMap((group) => group.scopes.map((scope) => scopes[key(scope)])),
      en.orgOauthConsent.scope.offline_access,
    ]);
    expect(lines("full", granted)).toHaveLength(23);
  });

  it("say a grant with its conditions, where the consent card says a kind of act", () => {
    const [line] = lines("candidate", ["material:write"]);
    expect(line).toBe(en.oauthConsent.scope.material_write);
    expect(line).toContain("even if private");
    expect(line).not.toBe(en.oauthConsent.act.material_write);
    const [staff] = lines("full", ["notification:write"]);
    expect(staff).toBe(en.orgOauthConsent.scope.notification_write);
    expect(staff).not.toBe(en.orgOauthConsent.act.notification_write);
  });

  it("are the evaluator seat's own three lines for that seat", () => {
    expect(lines("evaluator", [...CORE_EVALUATOR_SEAT_OAUTH_SCOPES, "offline_access"])).toEqual([
      en.orgOauthConsent.evaluator.scope.evaluation_read,
      en.orgOauthConsent.evaluator.scope.evaluation_write,
      en.orgOauthConsent.evaluator.scope.material_write,
      en.orgOauthConsent.scope.offline_access,
    ]);
  });

  it("name a module's permission by the module's line, and one that has lost its line as another permission, counted", () => {
    expect(
      lines(
        "candidate",
        ["profile:read", "test_ee:read", "gone_a:read", "gone_b:write", "openid"],
        {
          "test_ee:read": "test-ee scope, candidate (en)",
        },
      ),
    ).toEqual([
      en.oauthConsent.scope.profile_read,
      "test-ee scope, candidate (en)",
      `${en.oauthConsent.group.other.name} ×2`,
      en.oauthConsent.scope.openid,
    ]);
  });

  it("never print a permission's identifier", () => {
    for (const line of lines("candidate", ["profile:read", "gone_a:read", "offline_access"])) {
      expect(line).not.toMatch(/[a-z_]+:(read|write)|offline_access/);
    }
  });
});
