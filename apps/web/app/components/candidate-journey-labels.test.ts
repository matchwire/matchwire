import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaEngagementsCatalog from "../locales/ja/engagements.json";
import {
  CANDIDATE_DECISION_KINDS,
  ENGAGEMENT_NEXT_ACTORS,
  ENGAGEMENT_STAGES,
  JOB_COMPARISON_VERDICTS,
} from "@matchwire/schema";
import {
  comparisonVerdictLabels,
  DECISION_KIND_ORDER,
  decisionChipLabel,
  decisionKindLabels,
  isDecisionKindTab,
  JOURNEY_STAGE_ORDER,
  journeyStageLabels,
  nextWhatLabel,
  offerGuidance,
} from "./candidate-journey-labels";

/**
 * This module exclusively owns the eight decision labels and four
 * journey-stage labels, with values in the `decisions` catalog. The grep
 * guard fails if any of those twelve literals appears outside the catalog or
 * this module.
 */

const t = jaTestInstance().t;

const KIND_LABELS = [
  "提案",
  "合意",
  "日程を選ぶ",
  "選考を続けるか",
  "共有リクエスト",
  "マッチした求人",
  "条件を見直すか",
  "プロフィールを補うか",
] as const;
const STAGE_LABELS = [
  "日程調整中",
  "面談予定",
  "面談済み・結果待ち",
  "選考開始・書類選考中",
] as const;

describe("candidate-journey-labels single source", () => {
  it("uses catalog labels in canonical order: proposal, agreement, slot, continue, material, match, frame and fact", () => {
    expect([...DECISION_KIND_ORDER]).toEqual([
      "proposal",
      "agreement",
      "slot",
      "continue",
      "material",
      "match",
      "frame",
      "fact",
    ]);
    // The order IS the vocabulary: no kind stands outside it.
    expect([...DECISION_KIND_ORDER].sort()).toEqual([...CANDIDATE_DECISION_KINDS].sort());
    const labels = decisionKindLabels(t);
    expect(DECISION_KIND_ORDER.map((kind) => labels[kind])).toEqual([...KIND_LABELS]);
    expect(Object.keys(labels)).not.toContain("meet");
  });

  it("accepts only active kinds and history as tabs and rejects retired or unknown values", () => {
    expect(isDecisionKindTab("proposal")).toBe(true);
    expect(isDecisionKindTab("fact")).toBe(true);
    expect(isDecisionKindTab("meet")).toBe(false);
    expect(isDecisionKindTab("log")).toBe(false);
    expect(isDecisionKindTab(null)).toBe(false);
  });

  it("uses kind labels directly on chips without display aliases", () => {
    expect(decisionChipLabel(t, { kind: "proposal" })).toBe(KIND_LABELS[0]);
    expect(decisionChipLabel(t, { kind: "agreement" })).toBe(KIND_LABELS[1]);
    expect(decisionChipLabel(t, { kind: "slot" })).toBe(KIND_LABELS[2]);
    expect(decisionChipLabel(t, { kind: "continue" })).toBe(KIND_LABELS[3]);
    expect(decisionChipLabel(t, { kind: "material" })).toBe(KIND_LABELS[4]);
    expect(decisionChipLabel(t, { kind: "match" })).toBe(KIND_LABELS[5]);
    expect(decisionChipLabel(t, { kind: "frame" })).toBe(KIND_LABELS[6]);
    expect(decisionChipLabel(t, { kind: "fact" })).toBe(KIND_LABELS[7]);
  });

  it("orders progress as scheduling, meeting, awaiting and screening", () => {
    expect([...JOURNEY_STAGE_ORDER]).toEqual(["scheduling", "meeting", "awaiting", "screening"]);
    const labels = journeyStageLabels(t);
    expect(JOURNEY_STAGE_ORDER.map((stage) => labels[stage])).toEqual([...STAGE_LABELS]);
  });

  it("returns four match outcomes followed by two disclosure gaps", () => {
    const labels = comparisonVerdictLabels(t);
    expect(JOB_COMPARISON_VERDICTS.map((verdict) => labels[verdict])).toEqual([
      "一致",
      "一致",
      "不一致",
      "確認点",
      "非公開",
      "比較できません",
    ]);
  });
});

it("only shows reply instructions until the company records acceptance", () => {
  expect(offerGuidance(t, "interviewing")).toBeNull();
  expect(offerGuidance(t, null)).toBeNull();
  expect(offerGuidance(t, "offered")?.text).toBe(jaEngagementsCatalog.offer.reply);
  expect(offerGuidance(t, "accepted")?.text).toBe(jaEngagementsCatalog.offer.accepted);
});

describe("nextWhatLabel", () => {
  it("resolves all 12 category and actor pairs to catalog text without leaking keys", () => {
    for (const stage of ENGAGEMENT_STAGES) {
      for (const nextActor of ENGAGEMENT_NEXT_ACTORS) {
        const label = nextWhatLabel(t, { via: "apply", stage, nextActor });
        expect(label, `${stage}×${nextActor}`).not.toBe("");
        // i18next echoes undefined keys, so reject any label containing the key prefix.
        expect(label, `${stage}×${nextActor}`).not.toContain("nextWhat.");
      }
    }
  });

  it("covers Japanese scheduling and meeting for you and screening for their_agent", () => {
    expect(nextWhatLabel(t, { via: "apply", stage: "scheduling", nextActor: "you" })).toBe(
      "面談枠の提案が届いています。都合の合う枠を選ぶと会社が確定します",
    );
    expect(nextWhatLabel(t, { via: "conversation", stage: "meeting", nextActor: "you" })).toBe(
      "確定した面談に参加します",
    );
    expect(nextWhatLabel(t, { via: "apply", stage: "screening", nextActor: "their_agent" })).toBe(
      "書類選考の結果待ちです",
    );
  });

  it("overrides only interest with scheduling to explain mutual interest", () => {
    expect(
      nextWhatLabel(t, { via: "interest", stage: "scheduling", nextActor: "their_agent" }),
    ).toBe("両想いが成立。面談枠のすり合わせを始めます");
    // Interest overrides only scheduling; other stages use the base table.
    expect(nextWhatLabel(t, { via: "interest", stage: "meeting", nextActor: "you" })).toBe(
      "確定した面談に参加します",
    );
    // Scheduling through any other path also uses the base table.
    expect(
      nextWhatLabel(t, { via: "conversation", stage: "scheduling", nextActor: "their_agent" }),
    ).toBe("面談枠のすり合わせ中。先方の返答待ちです");
  });

  it("shows the wait for new company dates only for scheduling with their_agent after cancellation (D-139)", () => {
    const cancelled = "次の候補日が会社から届くのを待っています";
    expect(
      nextWhatLabel(t, {
        via: "conversation",
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: true,
      }),
    ).toBe(cancelled);
    expect(
      nextWhatLabel(t, {
        via: "apply",
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: true,
      }),
    ).toBe(cancelled);
    // The fact off (or absent): today's proposal-less scheduling copy.
    expect(
      nextWhatLabel(t, {
        via: "apply",
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: false,
      }),
    ).toBe("面談枠のすり合わせ中。先方の返答待ちです");
    // Every other stage × actor keeps the base table's own copy.
    for (const stage of ENGAGEMENT_STAGES) {
      for (const nextActor of ENGAGEMENT_NEXT_ACTORS) {
        if (stage === "scheduling" && nextActor === "their_agent") continue;
        expect(
          nextWhatLabel(t, { via: "apply", stage, nextActor, cancelledInterview: true }),
          `${stage}×${nextActor}`,
        ).toBe(nextWhatLabel(t, { via: "apply", stage, nextActor }));
      }
    }
    // The mutual-interest override stays ahead of it (a cancelled interview
    // implies a candidacy, so the two never meet in practice).
    expect(
      nextWhatLabel(t, {
        via: "interest",
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: true,
      }),
    ).toBe("両想いが成立。面談枠のすり合わせを始めます");
  });
});

// ---------------------------------------------------------------------------
// Prevent the kind and stage labels from appearing as source literals. To
// avoid partial matches for short words, scan only quoted literals and JSX
// text nodes.
// ---------------------------------------------------------------------------

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      // Catalog files are the canonical source and stay outside this scan.
      if (entry === "locales" || entry === "node_modules") continue;
      files.push(...sourceFiles(path));
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    if (path === SELF) continue;
    files.push(path);
  }
  return files;
}

const ALL_LABELS = [...KIND_LABELS, ...STAGE_LABELS];

describe("preventing hardcoded kind and category labels", () => {
  // Read during collection so filesystem latency stays outside each test's timeout.
  const files = sourceFiles(appDir);
  const sources = files.map((file) => ({ file, source: readFileSync(file, "utf8") }));

  it("scans a nonempty set of files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  for (const [index, label] of ALL_LABELS.entries()) {
    it(`label ${index + 1} does not appear literally outside locales/ and the label module`, () => {
      const literalPattern = new RegExp(`["'\`>]${label}["'\`<]`);
      for (const { file, source } of sources) {
        expect(literalPattern.test(source), `${relative(appDir, file)} hardcodes “${label}”`).toBe(
          false,
        );
      }
    });
  }

  it("avoids hardcoded nextWhat text on board cards and in nextbox", () => {
    // Tests legitimately assert Japanese copy, so scan implementation sources only.
    const nonTestSources = sources.filter(({ file }) => !/\.test\.tsx?$/.test(file));
    // Every nextWhat sentence the catalog holds, read from the catalog so a
    // new sentence joins the scan without a hand copy here.
    const leavesOf = (node: unknown): string[] =>
      typeof node === "string"
        ? [node]
        : Object.values(node as Record<string, unknown>).flatMap(leavesOf);
    const nextWhatLabels = leavesOf(jaEngagementsCatalog.nextWhat);
    for (const label of nextWhatLabels) {
      const literalPattern = new RegExp(`["'\`>]${label}["'\`<]`);
      for (const { file, source } of nonTestSources) {
        expect(
          literalPattern.test(source),
          `${relative(appDir, file)} hardcodes the nextWhat label “${label}”`,
        ).toBe(false);
      }
    }
  });

  it("uses amber only through approval button and record chip primitives on decision pages (§9)", () => {
    const targets = [
      join(appDir, "components", "candidate-journey-labels.ts"),
      join(appDir, "components", "decision-card.tsx"),
      join(appDir, "components", "match-note-box.tsx"),
      join(appDir, "components", "ui", "star-mark.tsx"),
      join(appDir, "routes", "decisions.tsx"),
      join(appDir, "routes", "decision-detail.tsx"),
      join(appDir, "routes", "home.tsx"),
      join(appDir, "routes", "reports.tsx"),
      join(appDir, "routes", "settings.tsx"),
      join(appDir, "lib", "comparison-rows.ts"),
    ];
    for (const file of targets) {
      expect(/amber/i.test(readFileSync(file, "utf8")), file).toBe(false);
    }
  });
});
