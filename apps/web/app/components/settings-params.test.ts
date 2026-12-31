import { describe, expect, it } from "vitest";
import {
  CANDIDATE_SETTINGS_TABS,
  candidateSettingsHref,
  parseSettingsTab,
  searchWithSettings,
  SETTINGS_TAB_RESERVED_IDS,
  SETTINGS_TABS,
  settingsHref,
  STAFF_SETTINGS_TABS,
} from "./settings-params";

function expectSettingsTabsUnion() {
  expect(SETTINGS_TABS).toEqual([
    "account",
    "notifications",
    "connections",
    "ai",
    "coordinator",
    "security",
    "data",
  ]);
  expect(STAFF_SETTINGS_TABS).not.toContain("coordinator");
  expect(STAFF_SETTINGS_TABS).not.toContain("drafting");
}

describe("parseSettingsTab round trips by realm", () => {
  it("accepts seven candidate tabs with account first and connections followed by ai and coordinator", () => {
    expect(CANDIDATE_SETTINGS_TABS).toEqual([
      "account",
      "notifications",
      "connections",
      "ai",
      "coordinator",
      "security",
      "data",
    ]);
    for (const tab of CANDIDATE_SETTINGS_TABS) {
      expect(parseSettingsTab(tab, "candidate")).toBe(tab);
    }
  });

  it("accepts six core staff tabs with developer supplied separately by EE", () => {
    expect(STAFF_SETTINGS_TABS).toEqual([
      "account",
      "notifications",
      "connections",
      "ai",
      "security",
      "data",
    ]);
    // The union is both rails folded together: staff's order plus the
    // candidate-only coordinator tab at its candidate position.
    expectSettingsTabsUnion();
    for (const tab of STAFF_SETTINGS_TABS) {
      expect(parseSettingsTab(tab, "staff")).toBe(tab);
    }
  });

  it("accepts EE tab IDs only for staff when supplied as the third argument", () => {
    expect(parseSettingsTab("test-ee", "staff", ["test-ee"])).toBe("test-ee");
    expect(parseSettingsTab("test-ee", "candidate", ["test-ee"])).toBeNull();
    expect(parseSettingsTab("test-ee", "staff")).toBeNull();
    expect(parseSettingsTab("test-ee", "staff", [])).toBeNull();
    // The core vocabulary stands beside the module's, and an alias never reaches it.
    expect(parseSettingsTab("account", "staff", ["test-ee"])).toBe("account");
    expect(parseSettingsTab("general", "staff", ["test-ee"])).toBe("account");
    expect(parseSettingsTab("other", "staff", ["test-ee"])).toBeNull();
  });

  it("allows ai on candidate URLs and developer only on staff URLs with the EE extension", () => {
    expect(parseSettingsTab("ai", "candidate")).toBe("ai");
    expect(parseSettingsTab("developer", "candidate")).toBeNull();
    expect(parseSettingsTab("developer", "staff")).toBeNull();
    expect(parseSettingsTab("developer", "staff", ["developer"])).toBe("developer");
    expect(parseSettingsTab("developer", "candidate", ["developer"])).toBeNull();
  });

  it("accepts coordinator on candidate URLs and returns null on staff URLs", () => {
    expect(parseSettingsTab("coordinator", "candidate")).toBe("coordinator");
    expect(parseSettingsTab("coordinator", "staff")).toBeNull();
    expect(candidateSettingsHref("coordinator")).toBe("/?settings=coordinator");
  });

  it("aliases legacy drafting to coordinator for candidates only", () => {
    // The retired id aliases the tab it was renamed to (the `general`
    // mechanism), and the alias never widens the staff vocabulary.
    expect(parseSettingsTab("drafting", "candidate")).toBe("coordinator");
    expect(parseSettingsTab("drafting", "staff")).toBeNull();
  });

  it("maps legacy general links to the default account tab in both realms", () => {
    expect(parseSettingsTab("general", "candidate")).toBe("account");
    expect(parseSettingsTab("general", "staff")).toBe("account");
  });

  it("returns null for unknown, empty or null tabs in either realm", () => {
    for (const realm of ["candidate", "staff"] as const) {
      expect(parseSettingsTab(null, realm)).toBeNull();
      expect(parseSettingsTab("", realm)).toBeNull();
      expect(parseSettingsTab("bogus", realm)).toBeNull();
      expect(parseSettingsTab("General", realm)).toBeNull();
      expect(parseSettingsTab("general ", realm)).toBeNull();
      expect(parseSettingsTab("settings", realm)).toBeNull();
    }
  });
});

describe("searchWithSettings preserves existing query parameters", () => {
  it("adds or replaces settings while keeping panel and other parameters", () => {
    const params = new URLSearchParams("panel=slot%3A11111111-1111-4111-8111-111111111111&tab=x");
    const opened = searchWithSettings(params, "notifications");
    expect(opened.get("settings")).toBe("notifications");
    expect(opened.get("panel")).toBe("slot:11111111-1111-4111-8111-111111111111");
    expect(opened.get("tab")).toBe("x");
    const switched = searchWithSettings(opened, "security");
    expect(switched.get("settings")).toBe("security");
    expect(switched.get("panel")).toBe("slot:11111111-1111-4111-8111-111111111111");
  });

  it("removes only settings for null", () => {
    const params = new URLSearchParams("settings=data&panel=x");
    const closed = searchWithSettings(params, null);
    expect(closed.get("settings")).toBeNull();
    expect(closed.get("panel")).toBe("x");
    // The input params object stays untouched (pure function).
    expect(params.get("settings")).toBe("data");
  });
});

describe("candidateSettingsHref candidate-owned deep links", () => {
  it("adds the tab to the candidate home root even for people with staff access (ADR-0240)", () => {
    expect(candidateSettingsHref("data")).toBe("/?settings=data");
    expect(candidateSettingsHref("account")).toBe("/?settings=account");
  });

  it("omits realm on open, switch and close and returns to the bare root on close", () => {
    const opened = new URL(candidateSettingsHref("data"), "http://r");
    expect(opened.searchParams.has("realm")).toBe(false);
    expect(opened.searchParams.get("settings")).toBe("data");
    const switched = searchWithSettings(opened.searchParams, "account");
    expect(switched.get("settings")).toBe("account");
    expect([...searchWithSettings(switched, null).keys()]).toEqual([]);
    expect(settingsHref(opened.pathname, opened.searchParams, null)).toBe("/");
  });
});

describe("settingsHref URL composition", () => {
  it("adds settings to the current pathname and full query on open", () => {
    expect(settingsHref("/reports", new URLSearchParams("q=a"), "notifications")).toBe(
      "/reports?q=a&settings=notifications",
    );
  });

  it("returns to the bare pathname when closing the sole settings parameter", () => {
    expect(settingsHref("/profile", new URLSearchParams("settings=notifications"), null)).toBe(
      "/profile",
    );
    expect(
      settingsHref("/profile", new URLSearchParams("settings=notifications&panel=x"), null),
    ).toBe("/profile?panel=x");
  });
});

describe("SETTINGS_TAB_RESERVED_IDS — a module's tab may take none of these", () => {
  it("is every tab id plus the retired ids that alias one, in that order", () => {
    expect(SETTINGS_TAB_RESERVED_IDS).toEqual([...SETTINGS_TABS, "general", "drafting"]);
  });

  it("every alias resolves to a core tab before a module tab is looked at", () => {
    for (const alias of ["general", "drafting"]) {
      expect(parseSettingsTab(alias, "staff", [alias])).not.toBe(alias);
      expect(parseSettingsTab(alias, "candidate", [alias])).not.toBe(alias);
    }
  });
});
