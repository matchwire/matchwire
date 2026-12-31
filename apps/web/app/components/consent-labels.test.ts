import type { ConsentEventKind, VisibilityLevel } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { consentRefusalLabel, consentVerbLabels, visibilityLevelLabels } from "./consent-labels";

/**
 * Japanese level and verb maps are compile-exhaustive: adding a visibility
 * level without a label fails the build. Values resolve through the Japanese
 * catalog and preserve the locked copy.
 */

const t = jaTestInstance().t;

describe("visibility-level labels", () => {
  it("is compile-exhaustive over the ordered levels and renders the 3 JA labels", () => {
    visibilityLevelLabels(t) satisfies Record<VisibilityLevel, string>;
    expect(visibilityLevelLabels(t)).toEqual({
      none: "非公開",
      anonymous: "匿名で公開",
      full: "氏名まで公開",
    });
  });

  it("labels both consent verbs (compile-exhaustive over ConsentEventKind)", () => {
    consentVerbLabels(t) satisfies Record<ConsentEventKind, string>;
    expect(consentVerbLabels(t)).toEqual({
      granted: "公開を許可",
      withdrawn: "公開を停止",
    });
  });

  it("maps every typed refusal to a JA message and falls back verbatim-safe", () => {
    for (const reason of ["not_self", "person_not_found", "grantee_not_found"]) {
      expect(consentRefusalLabel(t, reason)).not.toContain(reason);
    }
    expect(consentRefusalLabel(t, "unknown_reason")).toContain("unknown_reason");
  });
});
