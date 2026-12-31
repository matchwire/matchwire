import { describe, expect, it } from "vitest";
import * as publicApi from "./index";
import { notificationKindAdditionsWereRead } from "./notification-kind-store";

/**
 * The rules of adding, in the order a process meets them: nothing read at
 * import, every refusal before a read, then the first read — which finds the
 * core vocabulary, because no refused bundle kept an entry. The order of the
 * tests is the order of the state: this file is one process-wide state, read
 * for the first time in its last describe block. (That a later bundle replaces an
 * earlier one before a read is pinned at the top of
 * ./notification-kinds-added.test.ts.)
 */

const {
  CORE_NOTIFICATION_KINDS,
  CORE_NOTIFICATION_SUBJECT_KINDS,
  installNotificationKinds,
  notificationKinds,
  notificationSubjectKinds,
} = publicApi;

const displayName = {
  en: "Test kind",
  ja: "テストの種類",
  "zh-Hans": "测试种类",
  "zh-Hant": "測試種類",
};

const valid = {
  kind: "test_added_kind",
  workClass: "announcement",
  subjectKind: "job",
  description: "a kind a test added.",
  displayName,
};

describe("importing the package", () => {
  it("reads no vocabulary: the whole public surface is evaluated and the additions are still open", () => {
    // Not vacuous: the import above evaluated every module the package publishes.
    expect(Object.keys(publicApi).length).toBeGreaterThan(500);
    expect(publicApi.notificationKindSchema).toBeDefined();
    expect(publicApi.personWebhookEndpointKindsSchema).toBeDefined();
    expect(notificationKindAdditionsWereRead()).toBe(false);
  });
});

describe("a bundle with a bad entry", () => {
  const refusals: readonly (readonly [name: string, entry: unknown, message: RegExp])[] = [
    ["an entry that is not an object", "test_added_kind", /#1: an entry is an object/],
    [
      "a missing description",
      { ...valid, kind: "test_other_kind", description: undefined },
      /#1 \("test_other_kind"\): description is one sentence/,
    ],
    [
      "a kind that is not lowercase letters, digits and _",
      { ...valid, kind: "Test-Kind" },
      /#1 \("Test-Kind"\): kind is lowercase letters, digits and _/,
    ],
    [
      "a field an entry does not have",
      { ...valid, kind: "test_other_kind", recipientRealm: "candidate" },
      /#1 \("test_other_kind"\): "recipientRealm" is not a field of an entry/,
    ],
    [
      "a name every object already has",
      { ...valid, kind: "constructor" },
      /#1 \("constructor"\): kind is a name every object already has/,
    ],
    [
      "the name of a core kind",
      { ...valid, kind: "mutual_interest" },
      /#1 \("mutual_interest"\): kind is the name of a core kind/,
    ],
    [
      "a name the bundle already used",
      { ...valid },
      /#1 \("test_added_kind"\): kind appears twice in the bundle/,
    ],
    [
      "an unknown work class",
      { ...valid, kind: "test_other_kind", workClass: "urgent" },
      /#1 \("test_other_kind"\): workClass is one of decision_needed, exception, deadline, info_needed, announcement/,
    ],
    [
      "a person subject",
      { ...valid, kind: "test_other_kind", subjectKind: "person" },
      /#1 \("test_other_kind"\): subjectKind is person/,
    ],
    [
      "a subject kind that is a name every object already has",
      {
        ...valid,
        kind: "test_other_kind",
        subjectKind: "constructor",
        subjectDescription: "a record.",
      },
      /#1 \("test_other_kind"\): subjectKind is a name every object already has/,
    ],
    [
      "a subject kind of its own without a description",
      { ...valid, kind: "test_other_kind", subjectKind: "test_added_record" },
      /#1 \("test_other_kind"\): subjectKind "test_added_record" is not a core subject kind, so the entry needs a subjectDescription/,
    ],
    [
      "a description for a core subject kind",
      { ...valid, kind: "test_other_kind", subjectDescription: "a job." },
      /#1 \("test_other_kind"\): subjectKind "job" is a core subject kind/,
    ],
    [
      "a display name missing a language",
      { ...valid, kind: "test_other_kind", displayName: { ...displayName, ja: undefined } },
      /#1 \("test_other_kind"\): displayName has no name for "ja"/,
    ],
    [
      "an empty display name",
      { ...valid, kind: "test_other_kind", displayName: { ...displayName, "zh-Hant": "  " } },
      /#1 \("test_other_kind"\): displayName has no name for "zh-Hant"/,
    ],
    [
      "a display name in a language the product does not speak",
      { ...valid, kind: "test_other_kind", displayName: { ...displayName, fr: "Type de test" } },
      /#1 \("test_other_kind"\): displayName has "fr", which is not a language the product speaks/,
    ],
  ];

  it.each(refusals)(
    "refuses %s, naming the entry, before anything is read",
    (_name, entry, message) => {
      // The bad entry is second: the valid first entry must not be kept either.
      expect(() => installNotificationKinds([valid, entry])).toThrow(message);
      expect(notificationKindAdditionsWereRead()).toBe(false);
    },
  );

  it("refuses two entries that describe one subject kind of their own differently", () => {
    const own = { ...valid, subjectKind: "test_added_record", subjectDescription: "a record." };
    expect(() =>
      installNotificationKinds([
        own,
        { ...own, kind: "test_other_kind", subjectDescription: "another record." },
      ]),
    ).toThrow(
      /#1 \("test_other_kind"\): subjectKind "test_added_record" has a different subjectDescription/,
    );
  });

  it("refuses a bundle that is not an array", () => {
    expect(() => installNotificationKinds(valid as unknown as unknown[])).toThrow(
      /are an array of entries/,
    );
  });
});

describe("the first read, after every refusal above", () => {
  it("finds the core vocabulary: no refused bundle kept an entry, not even its valid first one", () => {
    expect(notificationKindAdditionsWereRead()).toBe(false);
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
    expect(notificationSubjectKinds()).toEqual([...CORE_NOTIFICATION_SUBJECT_KINDS]);
    expect(notificationKindAdditionsWereRead()).toBe(true);
  });

  it("from then on the same additions again change nothing, and different ones throw", () => {
    // Nothing was added before the read, so "the same" is the empty bundle.
    expect(() => installNotificationKinds([])).not.toThrow();
    expect(() => installNotificationKinds([valid])).toThrow(/can no longer change/);
    // A refused bundle is still refused for its entry, not for the read.
    expect(() => installNotificationKinds([{ ...valid, kind: "mutual_interest" }])).toThrow(
      /#0 \("mutual_interest"\): kind is the name of a core kind/,
    );
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
  });
});
