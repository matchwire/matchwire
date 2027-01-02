import {
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  CORE_EVALUATOR_SEAT_OAUTH_SCOPES,
} from "@matchwire/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { enTestInstance, jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_CONSENT_GROUPS } from "./candidate-consent-groups";
import { summarizeGrant } from "./consent-summary";
import type { Seat } from "./oauth-permissions";
import { STAFF_CONSENT_GROUPS } from "./staff-consent-groups";

const INSTANCES = { ja: jaTestInstance(), en: enTestInstance() };

/** The summary as the loader composes it; a scope with no line of its own reads `full line of <scope>`. */
function summary(seat: Seat, requested: readonly string[], language: "ja" | "en" = "ja") {
  return summarizeGrant(
    seat,
    requested,
    language,
    (key) => INSTANCES[language].t(`auth:${key}`),
    (scope) => `full line of ${scope}`,
  );
}

const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

describe("what the app views", () => {
  it("is one phrase when the request reads every area of the seat", () => {
    expect(summary("candidate", CORE_CANDIDATE_OAUTH_SCOPES).views).toBe(
      "求人と、自分の情報すべて",
    );
    expect(summary("full", CORE_EMPLOYER_OAUTH_SCOPES).views).toBe("この組織で見られる情報すべて");
    expect(summary("candidate", CORE_CANDIDATE_OAUTH_SCOPES, "en").views).toBe(
      "Jobs and all your information",
    );
    expect(summary("full", CORE_EMPLOYER_OAUTH_SCOPES, "en").views).toBe(
      "Everything you can see here",
    );
  });

  it("is the whole phrase for the reads alone: what the app does is the other part", () => {
    const reads = CORE_CANDIDATE_OAUTH_SCOPES.filter((scope) => scope.endsWith(":read"));
    expect(summary("candidate", reads).views).toBe("求人と、自分の情報すべて");
    expect(summary("candidate", reads).acts).toEqual([]);
  });

  it("names the areas of a partial request, joined by the language's own rule, in the order of the seat's areas", () => {
    const partial = ["application:read", "search:read", "profile:read"];
    expect(summary("candidate", partial).views).toBe("求人、プロフィールと条件、選考");
    expect(summary("candidate", partial, "en").views).toBe(
      "Jobs, profile and conditions, and selection",
    );
    expect(summary("candidate", ["search:read"], "en").views).toBe("Jobs");
    // One read short of every area is a partial request: the areas are named.
    const short = CORE_CANDIDATE_OAUTH_SCOPES.filter((scope) => scope !== "analytics:read");
    expect(summary("candidate", short).views).toBe(
      "求人、プロフィールと条件、選考、企業とのチャット、資料、通知、開示の設定",
    );
    expect(summary("full", ["posting:read", "thread:read"]).views).toBe(
      "求人と会社情報、候補者とのチャット",
    );
  });

  it("starts the sentence, and each area where it stands alone in the list, with a capital", () => {
    const { views, areas } = summary(
      "candidate",
      ["search:read", "profile:read", "test_ee:read"],
      "en",
    );
    expect(views).toBe("Jobs, profile and conditions, and full line of test_ee:read");
    expect(areas).toEqual(["Jobs", "Profile and conditions", "Full line of test_ee:read"]);
  });

  it("names an area once, however many of its reads are requested", () => {
    expect(summary("candidate", ["profile:read", "intent:read"]).areas).toEqual([
      "プロフィールと条件",
    ]);
  });

  it("adds the full line of a read the seat's areas do not hold, also after the whole phrase", () => {
    expect(summary("candidate", ["search:read", "test_ee:read"]).views).toBe(
      "求人、full line of test_ee:read",
    );
    expect(summary("candidate", [...CORE_CANDIDATE_OAUTH_SCOPES, "test_ee:read"]).views).toBe(
      "求人と、自分の情報すべて、full line of test_ee:read",
    );
  });

  it("is null when the request reads nothing: identity, renewal and a malformed name are no view", () => {
    for (const requested of [
      [],
      ["openid", "profile", "email", "offline_access"],
      ["profile_read"],
      ["profile:write"],
    ]) {
      expect(summary("candidate", requested).views, JSON.stringify(requested)).toBeNull();
      expect(summary("candidate", requested).areas, JSON.stringify(requested)).toEqual([]);
    }
  });
});

describe("what the app does in the person's place", () => {
  it("reads as four kinds of act when the candidate's request holds every write", () => {
    expect(summary("candidate", CORE_CANDIDATE_OAUTH_SCOPES).acts).toEqual([
      { id: "intent_write", text: "求人に応募し、提案や合意に答える" },
      { id: "talk", text: "企業に返信し、日程や辞退を伝える" },
      { id: "material_write", text: "資料や氏名・連絡先を企業に共有する" },
      { id: "settings", text: "プロフィールと設定を変える" },
    ]);
  });

  it("reads as four kinds of act when the hiring team's request holds every write", () => {
    expect(summary("full", CORE_EMPLOYER_OAUTH_SCOPES).acts).toEqual([
      { id: "reach", text: "候補者に求人を提案し、返信する" },
      { id: "selection", text: "選考を進め、資料や評価を依頼する" },
      { id: "jobs", text: "求人と会社情報を変え、公開する" },
      { id: "org", text: "タレントプールと通知先を変える" },
    ]);
  });

  it.each([
    // The merged line needs every scope it names.
    ["candidate", ["conversation:write"], ["conversation_write"]],
    ["candidate", ["application:write"], ["application_write"]],
    ["candidate", ["conversation:write", "application:write"], ["talk"]],
    ["candidate", ["profile:write", "notification:write"], ["profile_write", "notification_write"]],
    ["candidate", ["profile:write", "notification:write", "disclosure:write"], ["settings"]],
    ["full", ["intent:write"], ["intent_write"]],
    ["full", ["thread:write", "intent:write"], ["reach"]],
    ["full", ["pipeline:write", "evaluation:write"], ["pipeline_write", "evaluation_write"]],
    ["full", ["pipeline:write", "material:write", "evaluation:write"], ["selection"]],
    ["full", ["posting:write", "brief:write"], ["posting_write", "brief_write"]],
    ["full", ["posting:write", "company:write", "brief:write"], ["jobs"]],
    ["full", ["pool:write"], ["pool_write"]],
    ["full", ["pool:write", "notification:write"], ["org"]],
  ] as const)(
    "%s %j: a line that covers several permissions is drawn only when all of them are requested",
    (seat, requested, expected) => {
      expect(ids(summary(seat, requested).acts)).toEqual(expected);
    },
  );

  it("keeps the full line of a write it has no words for, in the card and in the list", () => {
    const { acts, deeds } = summary("candidate", ["profile:write", "test_ee:write"]);
    expect(acts).toEqual([
      { id: "profile_write", text: "プロフィールを編集する" },
      { id: "test_ee_write", text: "full line of test_ee:write" },
    ]);
    expect(deeds).toEqual(acts);
  });

  it("infers no act from identity, renewal, a read or a malformed name", () => {
    const requested = ["openid", "email", "offline_access", "intent_write", "intent:read"];
    expect(summary("candidate", requested).acts).toEqual([]);
    expect(summary("candidate", requested).deeds).toEqual([]);
  });
});

describe("the permission list: every area by its name, one line for each act", () => {
  it("lists the candidate's seven areas and seven acts for the whole request", () => {
    const { areas, deeds } = summary("candidate", CORE_CANDIDATE_OAUTH_SCOPES, "en");
    expect(areas).toEqual([
      "Jobs",
      "Profile and conditions",
      "Selection",
      "Chats with companies",
      "Materials",
      "Notifications",
      "Disclosure settings",
    ]);
    expect(deeds).toEqual([
      { id: "intent_write", text: "Apply to jobs and answer proposals" },
      { id: "conversation_write", text: "Reply in chats with companies" },
      { id: "application_write", text: "Answer interview times and withdraw" },
      { id: "material_write", text: "Share materials, name and contacts" },
      { id: "profile_write", text: "Edit your profile" },
      { id: "notification_write", text: "Change notification settings" },
      { id: "disclosure_write", text: "Change disclosure settings" },
    ]);
  });

  it("lists the hiring team's seven areas and ten acts for the whole request", () => {
    const { areas, deeds } = summary("full", CORE_EMPLOYER_OAUTH_SCOPES);
    expect(areas).toEqual([
      "求人と会社情報",
      "マッチした候補者",
      "候補者とのチャット",
      "選考",
      "分析",
      "求人の担当者",
      "通知",
    ]);
    expect(ids(deeds)).toEqual([
      "intent_write",
      "thread_write",
      "pipeline_write",
      "material_write",
      "evaluation_write",
      "posting_write",
      "company_write",
      "brief_write",
      "pool_write",
      "notification_write",
    ]);
  });

  it.each([
    ["candidate", CORE_CANDIDATE_OAUTH_SCOPES, CANDIDATE_CONSENT_GROUPS],
    ["full", CORE_EMPLOYER_OAUTH_SCOPES, STAFF_CONSENT_GROUPS],
  ] as const)(
    "%s: whatever part of the vocabulary is requested, no read and no write goes unnamed",
    (seat, vocabulary, groups) => {
      fc.assert(
        fc.property(fc.subarray([...vocabulary, "openid", "offline_access"]), (requested) => {
          const { views, acts, areas, deeds } = summary(seat, requested);
          const writes = requested.filter((scope) => scope.endsWith(":write"));
          const readAreas = groups.filter((group) =>
            group.scopes.some((scope) => scope.endsWith(":read") && requested.includes(scope)),
          );
          // One line per act in the list, and the card joins lines without dropping one.
          expect(deeds).toHaveLength(writes.length);
          expect(acts.length > 0).toBe(writes.length > 0);
          expect(acts.length).toBeLessThanOrEqual(deeds.length);
          expect(new Set(ids(acts)).size).toBe(acts.length);
          // One name per area read.
          expect(areas).toHaveLength(readAreas.length);
          expect(views === null).toBe(readAreas.length === 0);
        }),
      );
    },
  );
});

describe("the evaluator seat", () => {
  it("views its assigned evaluations and does the seat's two acts, in the seat's words", () => {
    expect(summary("evaluator", [...CORE_EVALUATOR_SEAT_OAUTH_SCOPES, "offline_access"])).toEqual({
      views: "依頼された評価と候補者の情報",
      acts: [
        { id: "evaluation_write", text: "担当の候補者の評価とコメントを保存する" },
        { id: "material_write", text: "評価のために経歴書をリクエストする" },
      ],
      areas: ["依頼された評価と候補者の情報"],
      deeds: [
        { id: "evaluation_write", text: "担当の候補者の評価とコメントを保存する" },
        { id: "material_write", text: "評価のために経歴書をリクエストする" },
      ],
    });
  });

  it("draws none of the hiring team's lines for the same permission names", () => {
    const evaluator = summary("evaluator", ["evaluation:write", "material:write"]);
    const staff = summary("full", ["evaluation:write", "material:write"]);
    expect(evaluator.views).toBeNull();
    for (const row of evaluator.acts) {
      expect(staff.acts.map((line) => line.text)).not.toContain(row.text);
    }
  });

  it("has nothing to say when the seat can use none of the request", () => {
    for (const requested of [[], ["offline_access"]]) {
      expect(summary("evaluator", requested)).toEqual({
        views: null,
        acts: [],
        areas: [],
        deeds: [],
      });
    }
  });
});
