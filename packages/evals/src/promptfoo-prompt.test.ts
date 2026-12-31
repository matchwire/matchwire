import { describe, expect, it } from "vitest";
import prompt from "../promptfoo/prompt.mjs";
import cases from "../promptfoo/tests.mjs";

/**
 * The Promptfoo prompt function serves exactly the lanes production code
 * calls; an unknown `vars.task` throws
 * instead of falling through to a default prompt, so a re-introduced orphan
 * lane fails loudly. These tests also stand in for a live `promptfooconfig.yaml`
 * run on PRs: they execute the same `prompt.mjs`/`tests.mjs` modules the config
 * loads.
 */

/** The lanes backed by a shipped prompt in `@matchwire/prompts`. */
const SHIPPED_LANE_TASKS = [
  "rewrite",
  "interpret_search_query",
  "draft_interest_note",
  "draft_profile_summary",
  "draft_conversation_reply",
  "detect_asked_profile_facts",
  "classify_private_condition",
  "read_availability_note",
  "classify_job_condition",
  "derive_job_criteria",
  "judge_job_fit",
  "brief_guide",
  "propose_brief_revision",
  "extract_import_fragment",
  "extract_company_import",
  "extract_job_import",
  "normalize_occupations",
] as const;

/** The extraction lanes render as a system+user chat-message array, mirroring
 * the shipped system-prompt + raw-document split in `@matchwire/jobs`. */
const CHAT_ARRAY_LANE_TASKS: ReadonlyArray<string> = [
  "extract_import_fragment",
  "extract_company_import",
  "extract_job_import",
];

const laneVars: Record<(typeof SHIPPED_LANE_TASKS)[number], Record<string, unknown>> = {
  rewrite: { task: "rewrite", text: "Five years of experience", fieldContext: "Work summary" },
  interpret_search_query: {
    task: "interpret_search_query",
    query: "Remote, at least JPY 6 million per year",
    locale: "ja",
  },
  draft_interest_note: {
    task: "draft_interest_note",
    jobTitle: "SRE",
    orgName: "Example Inc.",
    postingExcerpt: "Operate monitoring systems",
    profileSummary: "Seven years as a payments SRE",
    locale: "ja",
    instruction: "Use at most three sentences. Avoid a sales pitch.",
  },
  draft_profile_summary: {
    task: "draft_profile_summary",
    rawSummary: "I worked in payments for five years.",
    profileFacts: "Work: Backend Engineer at Acme Inc.\nSkills: TypeScript",
  },
  draft_conversation_reply: {
    task: "draft_conversation_reply",
    messages: JSON.stringify([{ speaker: "company", body: "Do you use English?" }]),
    topic: JSON.stringify({ kind: "job", jobTitle: "Backend engineer" }),
    orgName: "Example Inc.",
    profileSummary: "Five years in payments",
    locale: "ja",
  },
  detect_asked_profile_facts: {
    task: "detect_asked_profile_facts",
    messages: JSON.stringify([{ ref: "msg-a", body: "What are your salary expectations?" }]),
    sections: JSON.stringify(["desiredSalary"]),
  },
  classify_private_condition: {
    task: "classify_private_condition",
    conditionText: "JPY 8 million is acceptable for engineering roles",
  },
  read_availability_note: {
    task: "read_availability_note",
    noteText: "Weekdays after 7 pm or Saturday mornings",
    today: "2026-07-13",
    weekdayOfToday: "Monday",
  },
  classify_job_condition: {
    task: "classify_job_condition",
    conditionText: "Exclude those requesting over JPY 15 million",
  },
  derive_job_criteria: {
    task: "derive_job_criteria",
    meetCriteria: "Meet those who can explain design choices",
    declineCriteria: "Decline those seeking only management positions",
    maxCriteria: "8",
    locale: "ja",
  },
  judge_job_fit: {
    task: "judge_job_fit",
    criteria: "- [meet] meet-1: Can explain design choices",
    materials: "- [profile] profile:summary: Seven years as an SRE.",
    locale: "ja",
  },
  brief_guide: {
    task: "brief_guide",
    meetCriteria: "Meet those who have closed monthly accounts independently",
    declineCriteria: "(empty)",
    salaryLatitude: "(empty)",
    talkingPoints: "(empty)",
    publicSalary: "(not published)",
    locale: "ja",
  },
  propose_brief_revision: {
    task: "propose_brief_revision",
    meetCriteria: "Meet those who can explain design choices",
    declineCriteria: "(empty)",
    salaryLatitude: "(empty)",
    talkingPoints: "(empty)",
    criteria: "- [meet] meet-1: Can explain design choices",
    evidence:
      "- [decline:requirements_unmet] 0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01 (2026-07-30): Insufficient operations experience",
    maxItems: "5",
    locale: "ja",
  },
  extract_import_fragment: {
    task: "extract_import_fragment",
    resumeText: "Sam Jones\nPassed JLPT N2. TOEIC score of 900.",
  },
  extract_company_import: {
    task: "extract_company_import",
    sourceText: "Example Inc. Company profile\nFounded: April 2016\nEmployees: 85",
  },
  extract_job_import: {
    task: "extract_job_import",
    sourceText: "Hiring a backend engineer\nRequired skills: TypeScript",
  },
  normalize_occupations: {
    task: "normalize_occupations",
    items: JSON.stringify([{ id: "ja-01", text: "情シス" }]),
  },
};

describe("promptfoo prompt function", () => {
  it.each(SHIPPED_LANE_TASKS)("returns a prompt for the %s lane", (task) => {
    const output = prompt({ vars: laneVars[task] });
    if (Array.isArray(output)) {
      // The extraction lanes mirror their shipped system + user split
      // (`defaultExtractFragment` / `defaultExtractor` in @matchwire/jobs)
      // as a chat-message array.
      expect(CHAT_ARRAY_LANE_TASKS).toContain(task);
      expect(output.map((message) => message.role)).toEqual(["system", "user"]);
      for (const message of output) {
        expect(typeof message.content).toBe("string");
        expect(message.content.length).toBeGreaterThan(0);
      }
      return;
    }
    expect(typeof output).toBe("string");
    expect(output.length).toBeGreaterThan(0);
  });

  it("throws on an unknown task instead of falling through to a default prompt", () => {
    expect(() => prompt({ vars: { task: "match_rationale" } })).toThrow(
      /Unknown eval lane task "match_rationale"/,
    );
  });

  it("throws when task is missing entirely", () => {
    expect(() => prompt({ vars: {} })).toThrow(/Unknown eval lane task/);
  });
});

describe("promptfoo test cases", () => {
  it("every case renders through the prompt function without throwing", () => {
    for (const testCase of cases) {
      const output = prompt({ vars: testCase.vars });
      // A lane renders to a prompt string or (the three import lanes) a
      // system+user chat-message array.
      if (Array.isArray(output)) {
        expect(output.map((message) => message.role)).toEqual(["system", "user"]);
      } else {
        expect(typeof output).toBe("string");
      }
    }
  });
});
