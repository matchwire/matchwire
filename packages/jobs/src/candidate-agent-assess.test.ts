import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssessmentMaterial, JobFrameAssessment } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  ASSESS_PAGE_LIMIT,
  ASSESS_SUPPLY_SCAN_LIMIT,
  CANDIDATE_AGENT_ASSESS_CRON,
  CANDIDATE_AGENT_ASSESS_TASK,
  MAX_ASSESSMENTS_PER_PERSON_PER_RUN,
} from "./candidate-agent-assess";
import { assessmentInputDigest, privateConditionsDigest } from "@matchwire/db";

const here = dirname(fileURLToPath(import.meta.url));
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const source = withoutComments(readFileSync(join(here, "candidate-agent-assess.ts"), "utf8"));

/** Slice ② supplies; it never drafts, never delegates, never sends, and never files a card. */
const FORBIDDEN = [
  ["listStandingDelegations", "slice ② never reads a delegation — only execution acts on one"],
  ["consumeStandingDelegation", "slice ② supplies; it never acts on a delegation"],
  ["submitApplication", "assessing is where this slice stops (Non-goal 1)"],
  ["replyToConversation", "assessing is where this slice stops (Non-goal 1)"],
  ["request(?:Access|Permission|Approval)", "an assessment cannot seek more authority"],
  [
    "listJobsInFrameForBrowse",
    "a background run shows nothing — the browse read logs exposure (ADR-0072)",
  ],
  ["recordShownImpressions", "a background run shows nothing to anyone (ADR-0072)"],
  [
    "draftConversationReplyText",
    "the chat's reply draft has its own home and trigger — the assessment never drafts one",
  ],
  ["buildDraftConversationReplyInput", "no reply-draft input is assembled in this lane"],
  [
    "runConversationReplyDraft",
    "the chat's reply draft is its own task — the assessment never runs it under another name",
  ],
  ["setConversationReplyDraft", "the assessment never writes a chat's reply draft"],
  ["conversation-reply-draft", "the assessment imports nothing from the reply-draft task's module"],
  ["CONVERSATION_REPLY_DRAFT_TASK", "the assessment never enqueues the reply-draft task either"],
  ["conversation_reply_draft", "…nor by the task's literal name"],
  ["draftReply", "the run's injectable seams carry no reply seam"],
] as const;

describe("the assessment run's boundaries (AC15)", () => {
  for (const [name, why] of FORBIDDEN) {
    it(`never reaches for ${name} — ${why}`, () => {
      expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
    });
  }

  it("still finds the names it DOES use (the comment stripper did not eat the code)", () => {
    expect(source).toMatch(/\blistFrameMatchedJobIdsForPerson\b/);
    expect(source).toMatch(/\bupsertCandidateJobAssessment\b/);
    expect(source).toMatch(/\bassessJobAgainstFrame\b/);
  });

  it("grows no prompt of its own (AC11)", () => {
    expect(source).not.toMatch(/\bdraftApplicationTextPrompt\b/);
    expect(source).not.toMatch(/@matchwire\/prompts/);
  });

  it("keeps the per-person ceiling an explicit constant (R6 — the bound is structural)", () => {
    expect(ASSESS_PAGE_LIMIT).toBe(100);
  });

  it("carries no service-wide stop: no run-wide ceiling, no remaining read, no exhausted flag", () => {
    expect(source).not.toMatch(/\bremaining\b/);
    expect(source).not.toMatch(/attemptsLeft|budgetExhausted|runAssessmentsLeft/);
  });

  it("reads much wider than it assesses — otherwise a person's tail is never reached", () => {
    // A digest-skipped pair writes nothing but DOES occupy a read slot. If the window equalled the
    // ceiling, the same oldest N would be re-read every night forever.
    expect(ASSESS_SUPPLY_SCAN_LIMIT).toBeGreaterThan(MAX_ASSESSMENTS_PER_PERSON_PER_RUN * 10);
  });

  it("keeps the safety-net row at 19:00 UTC = 04:00 JST, on the task the monitor names (AC26)", () => {
    expect(CANDIDATE_AGENT_ASSESS_TASK).toBe("agent:candidate_assess");
    expect(CANDIDATE_AGENT_ASSESS_CRON).toBe("0 19 * * * agent:candidate_assess ?priority=10");
  });
});

// CI may lack the main branch. Compare the guard itself because removing a forbidden name could
// leave its tests green.
const SLICE_ONE_PINS = [
  [
    "../../db/src/candidate-agent-scan.test.ts",
    "7b9d9f255e543f41e73cb1492c887585f1d3f21a6f0398e59befdb5edd709930",
  ],
] as const;

const SLICE_TWO_NAMES = [
  "assessJobAgainstFrame",
  "assessJobForCandidate",
  "draftConversationReplyText",
  "upsertCandidateJobAssessment",
  "candidateJobAssessments",
  "modelFor",
] as const;

describe("slice ①'s guard is untouched (AC16)", () => {
  for (const [file, digest] of SLICE_ONE_PINS) {
    it(`${file} matches the reviewed scan guard, including its English diagnostics`, () => {
      expect(
        createHash("sha256")
          .update(readFileSync(join(here, file)))
          .digest("hex"),
      ).toBe(digest);
    });
  }

  it("slice ①'s two modules reach for none of slice ②'s names (which half moved, in words)", () => {
    const scans = ["../../db/src/candidate-agent-scan.ts", "candidate-agent-scan.ts"].map((file) =>
      withoutComments(readFileSync(join(here, file), "utf8")),
    );
    for (const name of SLICE_TWO_NAMES) {
      for (const scan of scans) {
        expect(scan).not.toMatch(new RegExp(`\\b${name}\\b`));
      }
    }
  });
});

describe("assessmentInputDigest (the AC7 premise)", () => {
  const first: AssessmentMaterial = {
    kind: "posting",
    ref: "posting:excerpt",
    text: "Payment infrastructure design.",
  };
  const second: AssessmentMaterial = {
    kind: "profile",
    ref: "profile:work[0]",
    text: "Billing infrastructure operations.",
  };
  const materials: AssessmentMaterial[] = [first, second];

  const VERDICTS: JobFrameAssessment = {
    occupation: "match",
    location: "inside",
    salary: "inside",
    workstyle: "inside",
  };

  const NO_CONDITIONS = privateConditionsDigest([]);

  it("is stable for identical inputs — an unchanged pair is left alone", () => {
    expect(assessmentInputDigest(materials, ["skills"], "ja", VERDICTS, [], NO_CONDITIONS)).toBe(
      assessmentInputDigest(materials, ["skills"], "ja", VERDICTS, [], NO_CONDITIONS),
    );
  });

  it("moves when the text, the ref, the order, the gaps, or the locale move", () => {
    const anchor = assessmentInputDigest(materials, ["skills"], "ja", VERDICTS, [], NO_CONDITIONS);
    for (const variant of [
      assessmentInputDigest(
        [{ ...first, text: "Different body." }, second],
        ["skills"],
        "ja",
        VERDICTS,
        [],
        NO_CONDITIONS,
      ),
      assessmentInputDigest(
        [{ ...first, ref: "posting:title" }, second],
        ["skills"],
        "ja",
        VERDICTS,
        [],
        NO_CONDITIONS,
      ),
      assessmentInputDigest([second, first], ["skills"], "ja", VERDICTS, [], NO_CONDITIONS),
      assessmentInputDigest(materials, ["skills", "summary"], "ja", VERDICTS, [], NO_CONDITIONS),
      assessmentInputDigest(materials, ["skills"], "en", VERDICTS, [], NO_CONDITIONS),
    ]) {
      expect(variant).not.toBe(anchor);
    }
  });

  it("moves on EVERY verdict axis — the skeleton cannot go stale behind an unchanged projection", () => {
    // `assessJobAgainstFrame` reads inputs the material projection does not carry (`posting.occupations`,
    // `posting.applicantLocation`, the office-mode frame). Hashing the fold's OUTPUT is what keeps a
    // short-circuit a proof that the stored skeleton is still right.
    const anchor = assessmentInputDigest(materials, ["skills"], "ja", VERDICTS, [], NO_CONDITIONS);
    for (const moved of [
      { ...VERDICTS, occupation: "outside" as const },
      { ...VERDICTS, location: "inside_remote" as const },
      { ...VERDICTS, salary: "outside" as const },
      { ...VERDICTS, workstyle: "no_condition" as const },
    ]) {
      expect(assessmentInputDigest(materials, ["skills"], "ja", moved, [], NO_CONDITIONS)).not.toBe(
        anchor,
      );
    }
  });

  it("moves when the requirement-arm records move — answering a requirement settles the record", () => {
    const anchor = assessmentInputDigest(materials, ["skills"], "ja", VERDICTS, [], NO_CONDITIONS);
    const recorded = assessmentInputDigest(
      materials,
      ["skills"],
      "ja",
      VERDICTS,
      [{ kind: "requirement", axis: "language", name: null, sectionId: "languages" }],
      NO_CONDITIONS,
    );
    expect(recorded).not.toBe(anchor);
    expect(
      assessmentInputDigest(
        materials,
        ["skills"],
        "ja",
        VERDICTS,
        [{ kind: "requirement", axis: "skill_proficiency", name: "Go", sectionId: "proficiency" }],
        NO_CONDITIONS,
      ),
    ).not.toBe(recorded);
  });
});
