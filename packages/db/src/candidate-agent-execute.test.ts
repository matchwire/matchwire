import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EXECUTE_PAGE_LIMIT,
  MAX_MOVES_PER_PERSON_PER_RUN,
  MAX_MOVES_PER_RUN,
} from "./candidate-agent-execute";

/**
 * Comments are stripped first: prose about what the arm does NOT call must neither satisfy nor trip the
 * check — only real call sites count.
 */
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

const SOURCES = ["candidate-agent-execute.ts", "../../jobs/src/candidate-agent-execute.ts"].map(
  (file) =>
    withoutComments(readFileSync(join(dirname(fileURLToPath(import.meta.url)), file), "utf8")),
);

/**
 * Match a bare identifier so an import alone fails. Each pattern names the boundary it protects.
 */
const FORBIDDEN = [
  ["modelFor", "no LLM in slice ③ — the arm is deterministic (Non-goal 4)"],
  ["assessJobForCandidate", "assessments are slice ②'s persisted rows, never regenerated"],
  ["draftApplicationText", "the coordinator drafts nothing — applying is the person's own act"],
  ["draftConversationReplyText", "conversation drafting never belongs to delegated execution"],
  [
    "upsertCandidateJobAssessment",
    "writing assessments is slice ②'s job — this arm never touches them",
  ],
  [
    "ensureCandidacyCore",
    "opening a selection record is the employer's proposal, never the person's agent (canon §2)",
  ],
  ["request(?:Access|Permission|Approval)", "the coordinator cannot seek more authority"],
  ["grantStandingDelegation", "the core can never widen its own mandate (Non-goal 3, ADR-0109)"],
  ["revokeStandingDelegation", "delegation changes are human-UI-only (Non-goal 3, ADR-0109)"],
  ["decide(?:Access|Permission|Approval)", "the coordinator cannot decide for the person"],
  ["recordShownImpressions", "a background run shows nothing to anyone (ADR-0072, R9)"],
  ["postMessageCore", "the coordinator sends no message in the person's name"],
  ["publishMessageNotifications", "nothing was sent, so nothing is published"],
  ["recordInterestCore", "the interest fold is the person's own hand, never the walk's"],
  ["registerMatchDeclineCore", "a reasoned suppression is a judgement — never filed here"],
  [
    "rejectRuleOutcome",
    "no rule licenses a write here — the reject's reader is the eligibility seam's SQL twin",
  ],
  ["listConversationsForPerson", "the walk reads no " + "scout" + ": nothing here answers one"],
  ["listPrivateConditionRows", "the walk reads no private condition: no rule steers it"],
  ["getJobPosting", "the walk reads no posting: there is no rule to judge one against"],
  [
    "cancelInterviewSlotForPerson",
    "the coordinator never cancels an interview — cancelling is a judgement the person or their own agent makes (product canon §2 matchwire, §5)",
  ],
  [
    "cancelInterviewSlot",
    "the coordinator never cancels an interview — the company's cancel verb is not the walk's either (product canon §2 matchwire, §5)",
  ],
] as const;

describe("the delegated execution arm's boundaries (AC14)", () => {
  for (const [name, why] of FORBIDDEN) {
    it(`never reaches for ${name} — ${why}`, () => {
      for (const source of SOURCES) {
        expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
      }
    });
  }

  it("still finds the names it DOES use (the comment stripper did not eat the code)", () => {
    expect(SOURCES[0]).toMatch(/\bconsumeStandingDelegation\b/);
    expect(SOURCES[0]).toMatch(/\brespondToInterviewSlot\b/);
    expect(SOURCES[0]).toMatch(/\bpickEarliestFitSlot\b/);
    // The boundary read is part of the line — a refactor that drops it silently goes red here.
    expect(SOURCES[0]).toMatch(/\bleadTimeBoundary\b/);
  });

  it("keeps the ceilings explicit constants (R9)", () => {
    expect(EXECUTE_PAGE_LIMIT).toBe(100);
    expect(MAX_MOVES_PER_PERSON_PER_RUN).toBe(3);
    expect(MAX_MOVES_PER_RUN).toBe(200);
  });
});
