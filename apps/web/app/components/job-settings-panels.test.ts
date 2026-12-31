import { jobSettingsPanelSeat, staffSettingsTabSeat } from "@matchwire/edition";
import { describe, expect, it } from "vitest";
import {
  JOB_SETTINGS_PANEL_RESERVED_KEYS,
  JOB_SETTINGS_PANELS,
  moduleJobSettingsPanels,
  resolveJobSettingsPanel,
} from "./job-settings-panels";

const tab = (seat: string, name: string) => ({
  seat,
  tab: name,
  label: `x:${name}`,
  testId: `settings-panel-link-${name}`,
});

describe("moduleJobSettingsPanels", () => {
  it("picks the tabs at the rail's seat, in the table's order, as key/label/testId", () => {
    const tabs = [
      tab(staffSettingsTabSeat.id, "developer"),
      tab(jobSettingsPanelSeat.id, "second"),
      tab(jobSettingsPanelSeat.id, "first"),
    ];
    expect(moduleJobSettingsPanels(tabs)).toEqual([
      { key: "second", label: "x:second", testId: "settings-panel-link-second" },
      { key: "first", label: "x:first", testId: "settings-panel-link-first" },
    ]);
  });

  it("an empty table (a build without a module) answers no panels", () => {
    expect(moduleJobSettingsPanels([])).toEqual([]);
  });
});

describe("resolveJobSettingsPanel", () => {
  it("a core key answers itself; absent, unknown and a module key with no module fall back to doc-eval", () => {
    for (const panel of JOB_SETTINGS_PANELS) {
      expect(resolveJobSettingsPanel(panel.key)).toBe(panel.key);
    }
    expect(resolveJobSettingsPanel(null)).toBe("doc-eval");
    expect(resolveJobSettingsPanel("garbage")).toBe("doc-eval");
    expect(resolveJobSettingsPanel("test-ee")).toBe("doc-eval");
    expect(resolveJobSettingsPanel("test-ee", [])).toBe("doc-eval");
  });

  it("the retired `eval` lands on the interview lane, whatever a module added", () => {
    expect(resolveJobSettingsPanel("eval")).toBe("interview-eval");
    expect(resolveJobSettingsPanel("eval", ["eval"])).toBe("interview-eval");
    // So the build reserves it beside the panels' keys: a module's panel under
    // `eval` would never open.
    expect(JOB_SETTINGS_PANEL_RESERVED_KEYS).toEqual([
      ...JOB_SETTINGS_PANELS.map((panel) => panel.key),
      "eval",
    ]);
  });

  it("a module key answers itself once a module added it; other values still fall back", () => {
    expect(resolveJobSettingsPanel("test-ee", ["test-ee"])).toBe("test-ee");
    expect(resolveJobSettingsPanel("other", ["test-ee"])).toBe("doc-eval");
    expect(resolveJobSettingsPanel("seat", ["test-ee"])).toBe("seat");
  });
});
