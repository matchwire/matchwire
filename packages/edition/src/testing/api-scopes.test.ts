import { describe, expect, it } from "vitest";
import type { ApiScopeContribution } from "../slots/api-scopes";
import { oneApiScope } from "../testing";

describe("oneApiScope", () => {
  it("is test_ee:read, grantable by both consents, with a line per side in each language it was given, and nothing else", () => {
    expect(oneApiScope(["en", "ja"])).toStrictEqual({
      scope: "test_ee:read",
      consent: {
        candidate: { en: "test-ee scope, candidate (en)", ja: "test-ee scope, candidate (ja)" },
        employer: { en: "test-ee scope, employer (en)", ja: "test-ee scope, employer (ja)" },
      },
    });
  });

  it("returns new plain objects on every call", () => {
    const one = oneApiScope(["en"]);
    const other = oneApiScope(["en"]);
    expect(one).not.toBe(other);
    expect(one.consent).not.toBe(other.consent);
    expect(one.consent.candidate).not.toBe(other.consent.candidate);
    expect(one.consent.candidate).not.toBe(one.consent.employer);
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(one.consent)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(one.consent.candidate)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type, and takes another consent with a spread", () => {
    const entry: ApiScopeContribution = oneApiScope(["en"]);
    const keysOnly: ApiScopeContribution = { ...entry, consent: {} };
    const employerOnly: ApiScopeContribution = {
      ...entry,
      consent: { employer: entry.consent.employer },
    };
    expect(keysOnly).toStrictEqual({ scope: "test_ee:read", consent: {} });
    expect(Object.keys(employerOnly.consent)).toEqual(["employer"]);
  });
});
