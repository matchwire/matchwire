import { describe, expect, it } from "vitest";
import { staffSettingsHref, STAFF_SETTINGS_TABS } from "./settings-params";

describe("staffSettingsHref", () => {
  it("answers a relative URL over the staff home for every staff tab", () => {
    for (const tab of STAFF_SETTINGS_TABS) {
      expect(staffSettingsHref(tab)).toBe(`/org?settings=${tab}`);
    }
  });
});
