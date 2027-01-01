import { describe, expect, it } from "vitest";
import {
  addedStaffNotificationSettingsRowsFor,
  externalNotificationSettingFor,
  installNotificationKinds,
  type NotificationKind,
  type NotificationKindAddition,
} from "./notification";
import { readNotificationKindAdditions } from "./notification-kind-store";

/** The vocabulary with added kinds that say how they go out by email and push. */

const everyLanguage = <Value>(value: Value) => ({
  en: value,
  ja: value,
  "zh-Hans": value,
  "zh-Hant": value,
});
const base = {
  workClass: "deadline",
  subjectKind: "organization",
  description: "a kind a test added.",
  displayName: everyLanguage("Test"),
} as const;
const copy = everyLanguage({ subject: "A subject", body: "A body." });
const row = (key: string) => ({ settingsRow: { key, label: everyLanguage(`Line ${key}`) } });

const entries: readonly NotificationKindAddition[] = [
  { ...base, kind: "test_first", send: { copy, path: "/org/a", control: row("test_shared") } },
  { ...base, kind: "test_second", send: { copy, path: "/org/b", control: row("test_shared") } },
  { ...base, kind: "test_third", send: { copy, path: "/org/c", control: row("test_own") } },
  {
    ...base,
    kind: "test_asked_for",
    workClass: "announcement",
    send: { copy, path: "/org/d", control: { askedFor: everyLanguage("Stop it there.") } },
  },
  { ...base, kind: "test_record_only" },
];
installNotificationKinds(entries);

const settingFor = (kind: string) => externalNotificationSettingFor(kind as NotificationKind);

describe("added kinds that go out by email and push", () => {
  it("each kind answers with its own send, and a kind without one goes out by neither", () => {
    expect(settingFor("test_second")).toEqual(entries[1]?.send);
    expect(settingFor("test_asked_for")).toEqual(entries[3]?.send);
    expect(settingFor("test_record_only")).toBeNull();
    // A stored row can carry a kind of a module that is not loaded any more.
    expect(settingFor("test_never_added")).toBeNull();
  });

  it("a core kind keeps the preference row that carries it", () => {
    expect(settingFor("interview_cancelled")).toBe("interview_schedule_updated");
    expect(settingFor("job_published")).toBeNull();
  });

  it("kinds with one key share one settings line, and an evaluator has none", () => {
    for (const role of ["admin", "member"] as const) {
      expect(addedStaffNotificationSettingsRowsFor({ role })).toEqual([
        { key: "test_shared", label: everyLanguage("Line test_shared") },
        { key: "test_own", label: everyLanguage("Line test_own") },
      ]);
    }
    expect(addedStaffNotificationSettingsRowsFor({ role: "evaluator" })).toEqual([]);
  });

  it("keeps a copy frozen at every level", () => {
    const send = readNotificationKindAdditions()[0]?.send;
    expect(send).not.toBe(entries[0]?.send);
    for (const part of [send, send?.copy, send?.copy.ja, send?.control.settingsRow?.label]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });
});
