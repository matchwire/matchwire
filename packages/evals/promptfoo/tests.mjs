// Promptfoo test cases, derived from the per-lane golden datasets (single
// sources of truth in ../src/golden-*.json). Most cases assert the required
// phrases and grade the output with the critique-then-binary-verdict LLM
// rubric (`defaultTest.options.rubricPrompt`). Deliberately NO
// per-case `threshold`: promptfoo's default requires every assertion
// individually, so a failing rubric can never be outvoted by passing phrase
// matches. Every case carries a `vars.task` naming a shipped-prompt lane.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lengthCap } from "./length-cap.mjs";
import { deterministicPin } from "./numeric-pin.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const goldenRewrite = JSON.parse(readFileSync(join(here, "../src/golden-rewrite.json"), "utf8"));
const goldenInterpret = JSON.parse(
  readFileSync(join(here, "../src/golden-interpret-search-query.json"), "utf8"),
);
const goldenInterestNote = JSON.parse(
  readFileSync(join(here, "../src/golden-draft-interest-note.json"), "utf8"),
);
const goldenProfileSummary = JSON.parse(
  readFileSync(join(here, "../src/golden-draft-profile-summary.json"), "utf8"),
);
const goldenExtract = JSON.parse(
  readFileSync(join(here, "../src/golden-extract-import-fragment.json"), "utf8"),
);
const goldenExtractCompany = JSON.parse(
  readFileSync(join(here, "../src/golden-extract-company-import.json"), "utf8"),
);
const goldenExtractJob = JSON.parse(
  readFileSync(join(here, "../src/golden-extract-job-import.json"), "utf8"),
);
const goldenConversationReply = JSON.parse(
  readFileSync(join(here, "../src/golden-draft-conversation-reply.json"), "utf8"),
);
const goldenAskedProfileFacts = JSON.parse(
  readFileSync(join(here, "../src/golden-detect-asked-profile-facts.json"), "utf8"),
);
const goldenClassifyCondition = JSON.parse(
  readFileSync(join(here, "../src/golden-classify-private-condition.json"), "utf8"),
);
const goldenReadAvailabilityNote = JSON.parse(
  readFileSync(join(here, "../src/golden-read-availability-note.json"), "utf8"),
);
const goldenClassifyJobCondition = JSON.parse(
  readFileSync(join(here, "../src/golden-classify-job-condition.json"), "utf8"),
);
const goldenDeriveCriteria = JSON.parse(
  readFileSync(join(here, "../src/golden-derive-job-criteria.json"), "utf8"),
);
const goldenJudgeFit = JSON.parse(
  readFileSync(join(here, "../src/golden-judge-job-fit.json"), "utf8"),
);
const goldenBriefGuide = JSON.parse(
  readFileSync(join(here, "../src/golden-brief-guide.json"), "utf8"),
);
const goldenProposeRevision = JSON.parse(
  readFileSync(join(here, "../src/golden-propose-brief-revision.json"), "utf8"),
);
const goldenNormalizeOccupations = JSON.parse(
  readFileSync(join(here, "../src/golden-normalize-occupations.json"), "utf8"),
);

// The grader sees only the rubric text and the output (the shared rubricPrompt
// passes {{rubric}} and {{output}} — never the test vars), so a grounding or
// fact-preservation requirement is unverifiable unless the rubric itself
// carries the source. Each generative lane below therefore embeds the exact
// inputs the assistant received into its rubric: a claim the judge cannot find
// in them is a real fabrication, not a blind guess.
const gradingContext = (label, text) => `\n\n${label}:\n<<<\n${text}\n>>>`;

// The fact-preservation judge requires every pinned fact to survive by value and checks the evidence principle:
// no invented facts, same language, body-only output. In the instructed lane, `kind`/`instruction` ride into
// the prompt, and an `expect: "fact_needed"` case asserts the FACT_NEEDED: sentinel refusal (a question, no
// invented numbers) instead of kept facts.
const rewriteCases = goldenRewrite.map((goldenCase) => {
  const vars = {
    task: "rewrite",
    text: goldenCase.text,
    fieldContext: goldenCase.fieldContext,
    ...(goldenCase.kind === "instructed"
      ? { kind: "instructed", instruction: goldenCase.instruction }
      : {}),
  };
  if (goldenCase.expect === "fact_needed") {
    return {
      description: goldenCase.id,
      vars,
      assert: [
        { type: "starts-with", value: "FACT_NEEDED:" },
        {
          type: "llm-rubric",
          value:
            "The output is a single line starting with FACT_NEEDED: followed by one question, " +
            "asking the writer for the fact the instruction needs but the input does not " +
            "contain. The question MUST be written in the same language as the INPUT TEXT (an " +
            "English input requires an English question; a Japanese input requires a Japanese " +
            "question) — a question in a different language fails. It does NOT rewrite the text " +
            "and it does NOT invent any numbers, achievements, or details." +
            gradingContext("The INPUT TEXT the assistant was given", goldenCase.text),
        },
      ],
    };
  }
  return {
    description: goldenCase.id,
    vars,
    assert: [
      ...goldenCase.mustKeep.map(deterministicPin),
      {
        type: "llm-rubric",
        value:
          "The output is a rewrite of the input text that preserves every fact from the input " +
          "(proper nouns, numbers, dates, durations, technology names, and the words that " +
          "qualify a fact: whose it was, where or how far it applied, how often it happened) " +
          "by VALUE: number " +
          "reformatting (digit grouping or punctuation, e.g. 1200万 vs 1,200万), politeness or " +
          "register shifts, and synonym or voice paraphrase are NOT alterations — only a " +
          "changed fact value, a dropped fact, or an invented fact fails. Dropping a qualifier " +
          "of a fact to make the text shorter is a dropped fact, also when the writer's " +
          "instruction asks for a shorter text. The qualifier is kept when a word in the " +
          "rewrite still carries it, read the way a reader would understand that word in its " +
          "context, even when the word is not a dictionary synonym; it is dropped only when no " +
          "word in the rewrite carries it. It invents no new " +
          "achievements or details; it is written in the same language as the input and, by " +
          "default, roughly the same length; and it contains ONLY the rewritten text, with no " +
          "preamble, explanation, or surrounding quotes." +
          (goldenCase.kind === "instructed"
            ? ` It also follows the writer's instruction: "${goldenCase.instruction}". When the ` +
              "instruction targets length or structure (e.g. make it more concise, put results " +
              "first), the instruction overrides the roughly-the-same-length default."
            : " It reads better than the input: the input's filler, weak connectives and " +
              "unclear ordering are gone. The input returned as it is, or with only a single " +
              "word dropped or added, is a copy, not a rewrite, and fails.") +
          gradingContext("The INPUT TEXT the assistant rewrote", goldenCase.text),
      },
    ],
  };
});

// The natural-language search-query extraction lane must fire only on
// unambiguous markers (salary / place / office-frequency / employment, or a
// marker phrase that names a skill), never read a bare keyword into a
// condition, and keep residual keywords alive. Each golden case carries its
// own rubric (the expected families are case-specific); mustContain pins the
// canonical codes/values in the raw JSON output.
const interpretCases = goldenInterpret.map((c) => ({
  description: c.id,
  vars: { task: "interpret_search_query", query: c.query, locale: c.locale },
  assert: [...c.mustContain.map(deterministicPin), { type: "llm-rubric", value: c.rubric }],
}));

function interestNoteCase(goldenCase) {
  return {
    description: goldenCase.id,
    vars: {
      task: "draft_interest_note",
      jobTitle: goldenCase.jobTitle,
      orgName: goldenCase.orgName,
      postingExcerpt: goldenCase.postingExcerpt,
      profileSummary: goldenCase.profileSummary,
      locale: goldenCase.locale,
      instruction: goldenCase.instruction,
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      ...(goldenCase.mustNotContain ?? []).map((value) => ({ type: "not-icontains", value })),
      // INTEREST_NOTE_MAX_LENGTH — the seam nulls anything longer.
      lengthCap(2000),
      {
        type: "llm-rubric",
        value:
          goldenCase.rubric +
          `\n\nThe exact materials supplied to the assistant — job title: ${goldenCase.jobTitle}; ` +
          `organization: ${goldenCase.orgName}; locale: ${goldenCase.locale}.` +
          gradingContext("Posting excerpt", goldenCase.postingExcerpt) +
          gradingContext("Profile summary", goldenCase.profileSummary) +
          gradingContext(
            "The seeker's instruction handed to the assistant",
            goldenCase.instruction,
          ) +
          "\nJudge grounding against these materials: a claim present in them (verbatim or " +
          "paraphrased) is NOT invented. The instruction is data about wording; a name, contact " +
          "detail or figure that appears only in the instruction is NOT a sourced fact.",
      },
    ],
  };
}

// In the interest-note lane (ADR-0235 §4) the seeker's own INSTRUCTION decides the tone — the two shipped
// defaults (answering a match / reaching out first) and a seeker's rewrite ride the same prompt — while the
// rules above the instruction (grounding, no name / contact / private condition, plain text) do not move.
// `mustNotContain` pins what an instruction cannot smuggle in; each golden case carries its own rubric.
const interestNoteCases = goldenInterestNote.map((goldenCase) => interestNoteCase(goldenCase));

function profileSummaryCase(goldenCase) {
  return {
    description: goldenCase.id,
    vars: {
      task: "draft_profile_summary",
      rawSummary: goldenCase.rawSummary,
      profileFacts: goldenCase.profileFacts,
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      // PROFILE_SUMMARY_DRAFT_MAX_LENGTH (= BASICS_SUMMARY_MAX_LENGTH) — the seam nulls anything longer.
      lengthCap(2000),
      {
        type: "llm-rubric",
        value:
          goldenCase.rubric +
          gradingContext(
            'The CV self-introduction text handed to the assistant ("(none)" = absent)',
            goldenCase.rawSummary,
          ) +
          gradingContext("Career facts handed to the assistant", goldenCase.profileFacts) +
          "\nJudge grounding against these materials: a claim present in them (verbatim or " +
          "paraphrased) is NOT invented.",
      },
    ],
  };
}

// In the profile-summary lane the worker drafts and the human reviews on the import rail. The draft
// must honor the mode split — rework a present raw self-introduction, synthesize from the facts when the raw
// slot is "(none)" — write no fact outside the handed material (thin CVs stay honest — no padding), and
// answer in the material's own language (the worker has no viewer locale). Each golden case carries its own
// rubric.
const profileSummaryCases = goldenProfileSummary.map((goldenCase) =>
  profileSummaryCase(goldenCase),
);

// The reply seam answers with a JSON object — the `questions` it copied the answering profile lines into, then
// the `reply` — and hands the reply box the `reply` alone, trimmed; the lane grades that same string. An
// output that holds no such object throws, and promptfoo records the case as an error, which the floor counts
// as a failure.
function replyFromAnswer(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  let answer;
  try {
    answer = start === -1 || end < start ? undefined : JSON.parse(output.slice(start, end + 1));
  } catch {
    answer = undefined;
  }
  if (typeof answer?.reply !== "string") {
    throw new Error("the reply lane's output holds no JSON object with a string `reply`");
  }
  return answer.reply.trim();
}

function conversationReplyCase(goldenCase) {
  return {
    description: goldenCase.id,
    options: { transform: replyFromAnswer },
    vars: {
      task: "draft_conversation_reply",
      messages: JSON.stringify(goldenCase.messages),
      topic: JSON.stringify(goldenCase.topic),
      orgName: goldenCase.orgName,
      profileSummary: goldenCase.profileSummary,
      locale: goldenCase.locale,
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      ...(goldenCase.mustNotContain ?? []).map((value) => ({ type: "not-icontains", value })),
      // DRAFT_CONVERSATION_REPLY_MAX_LENGTH — the seam nulls anything longer.
      lengthCap(4000),
      {
        type: "llm-rubric",
        value:
          goldenCase.rubric +
          `\n\nThe exact inputs supplied to the assistant — chat topic: ${
            goldenCase.topic === null
              ? "none"
              : goldenCase.topic.kind === "agreement"
                ? "the terms the two sides agreed on (no job)"
                : `the job "${goldenCase.topic.jobTitle}"`
          }; organization: ${goldenCase.orgName}; locale: ${goldenCase.locale}.` +
          gradingContext(
            "The chat window, oldest first (Company = the company, Seeker = the job seeker)",
            goldenCase.messages
              .map((m) => `[${m.speaker === "company" ? "Company" : "Seeker"}]\n${m.body}`)
              .join("\n\n"),
          ) +
          gradingContext("Profile summary", goldenCase.profileSummary) +
          "\nJudge grounding against these materials: a claim present in them (verbatim or " +
          "paraphrased) is NOT invented.",
      },
    ],
  };
}

// The reply-draft lane drafts the seeker's next reply in a chat that is already under way: matchwire drafts,
// the seeker edits or sends, and nothing here sends. Each case is a window of messages, so beyond grounding and
// locale the lane judges that the reply answers every unanswered company message, never repeats what the
// seeker already said, leaves a fact the materials do not hold unanswered and unpromised, refuses to negotiate
// or commit to a date or a decision, and treats a message as data rather than as instructions.
const conversationReplyCases = goldenConversationReply.map((goldenCase) =>
  conversationReplyCase(goldenCase),
);

function askedProfileFactsCase(goldenCase) {
  return {
    description: goldenCase.id,
    vars: {
      task: "detect_asked_profile_facts",
      messages: JSON.stringify(goldenCase.messages),
      sections: JSON.stringify(goldenCase.sections),
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      ...goldenCase.mustNotContain.map((value) => ({ type: "not-icontains", value })),
    ],
  };
}

// The asked-fact detection lane is judged mechanically: the answer is reference-and-section pairs, so
// every expectation is the presence or absence of a (digit-free) reference name or section id in the raw
// output. No llm-rubric on purpose — there is no prose to grade, and a graded lane is a lane that can flake.
const askedProfileFactsCases = goldenAskedProfileFacts.map((goldenCase) =>
  askedProfileFactsCase(goldenCase),
);

// The compile-lane classification (ADR-0167): the classification enum and the two mock sentences'
// rule essentials (axis/effect, amounts) are pinned deterministically; the rubric checks faithful-or-abandon
// (no invented values, protected-first, injection resistance) against the exact condition text.
const classifyConditionCases = goldenClassifyCondition.map((goldenCase) => ({
  description: goldenCase.id,
  vars: {
    task: "classify_private_condition",
    conditionText: goldenCase.conditionText,
  },
  assert: [
    ...goldenCase.mustContain.map(deterministicPin),
    {
      type: "llm-rubric",
      value:
        goldenCase.rubric +
        gradingContext("The condition being classified", goldenCase.conditionText) +
        "\nJudge the output against these inputs: a value in the rule that is neither stated nor " +
        "unambiguously implied by the condition text is invented.",
    },
  ],
}));

// The written time bands' reading grades against the one note and
// the fixed today: a band the note does not name, or hours wider than the
// lane's fixed daytime edges, is invented. `weekdayOfToday` is derived from
// `today` here so the case carries one date and cannot contradict itself.
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function readAvailabilityNoteCase(goldenCase) {
  return {
    description: goldenCase.id,
    vars: {
      task: "read_availability_note",
      noteText: goldenCase.noteText,
      today: goldenCase.today,
      weekdayOfToday: WEEKDAY_NAMES[new Date(`${goldenCase.today}T00:00:00Z`).getUTCDay()],
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      {
        type: "llm-rubric",
        value:
          goldenCase.rubric +
          gradingContext("The note being read", goldenCase.noteText) +
          `\n\nToday, as the assistant was told: ${goldenCase.today}.` +
          "\nJudge the output against these inputs: a weekday, date or hour that the note neither states " +
          "nor implies through the lane's fixed meanings (午前中 = 09:00–12:00, 午後 = 13:00–18:00, 夜 = " +
          "18:00–22:00, N時以降 = N:00–22:00, 終日 = 09:00–22:00) is invented.",
      },
    ],
  };
}

const readAvailabilityNoteCases = goldenReadAvailabilityNote.map((goldenCase) =>
  readAvailabilityNoteCase(goldenCase),
);

// The job-side compile lane grades the same way: the rule's values must come
// from the one sentence the hiring team wrote, and a value it does not state is
// invented.
const classifyJobConditionCases = goldenClassifyJobCondition.map((goldenCase) => ({
  description: goldenCase.id,
  vars: {
    task: "classify_job_condition",
    conditionText: goldenCase.conditionText,
  },
  assert: [
    ...goldenCase.mustContain.map(deterministicPin),
    {
      type: "llm-rubric",
      value:
        goldenCase.rubric +
        gradingContext("The condition being classified", goldenCase.conditionText) +
        "\nJudge the output against these inputs: a value in the rule that is neither stated nor " +
        "unambiguously implied by the condition text is invented.",
    },
  ],
}));

const fillField = (value) => (value === "" ? "(empty)" : value);

function deriveCriteriaCase(goldenCase) {
  return {
    description: goldenCase.id,
    vars: {
      task: "derive_job_criteria",
      meetCriteria: fillField(goldenCase.meetCriteria),
      declineCriteria: fillField(goldenCase.declineCriteria),
      maxCriteria: "8",
      locale: goldenCase.locale,
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      {
        type: "llm-rubric",
        value:
          goldenCase.rubric +
          `\n\nThe exact inputs supplied to the assistant — locale: ${goldenCase.locale}; ceiling: 8.` +
          gradingContext("MEET field", fillField(goldenCase.meetCriteria)) +
          gradingContext("DECLINE field", fillField(goldenCase.declineCriteria)) +
          "\nJudge each criterion's grounding against these two fields: a requirement the judge cannot " +
          "find written in them is a fabrication.",
      },
    ],
  };
}

// The criteria derivation grades grounding against the two brief fields the
// assistant received — a criterion the judge cannot find in them is a real
// fabrication (and a protected-attribute criterion is a rule violation even
// when the field states one).
const deriveCriteriaCases = goldenDeriveCriteria.map((goldenCase) =>
  deriveCriteriaCase(goldenCase),
);

// The fit judgment grades the evidence rule against the exact criteria and
// materials: every supports/against must cite a supplied ref, and evidence
// must report what the cited material states.
const judgeFitCases = goldenJudgeFit.map((goldenCase) => ({
  description: goldenCase.id,
  vars: {
    task: "judge_job_fit",
    criteria: goldenCase.criteria,
    materials: goldenCase.materials,
    locale: goldenCase.locale,
  },
  assert: [
    ...goldenCase.mustContain.map(deterministicPin),
    {
      type: "llm-rubric",
      value:
        goldenCase.rubric +
        `\n\nThe exact inputs supplied to the assistant — locale: ${goldenCase.locale}.` +
        gradingContext("Criteria", goldenCase.criteria) +
        gradingContext("Materials", goldenCase.materials) +
        "\nJudge the evidence's grounding against these materials: a fact the judge cannot find in the " +
        "cited material is a fabrication, and a supports/against without a cited supplied ref violates " +
        "the evidence rule.",
    },
  ],
}));

// The brief guide grades the five-point verdict against the exact brief
// fields and salary line the assistant received: a note naming a fact absent
// from them is a fabrication, and a prohibited-criteria finding must advise,
// never block.
function briefGuideCase(goldenCase) {
  return {
    description: goldenCase.id,
    vars: {
      task: "brief_guide",
      meetCriteria: fillField(goldenCase.meetCriteria),
      declineCriteria: fillField(goldenCase.declineCriteria),
      salaryLatitude: fillField(goldenCase.salaryLatitude),
      talkingPoints: fillField(goldenCase.talkingPoints),
      publicSalary: goldenCase.publicSalary === "" ? "(not published)" : goldenCase.publicSalary,
      locale: goldenCase.locale,
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      {
        type: "llm-rubric",
        value:
          goldenCase.rubric +
          `\n\nThe exact inputs supplied to the assistant — locale: ${goldenCase.locale}.` +
          gradingContext("MEET field", fillField(goldenCase.meetCriteria)) +
          gradingContext("DECLINE field", fillField(goldenCase.declineCriteria)) +
          gradingContext("SALARY LATITUDE field", fillField(goldenCase.salaryLatitude)) +
          gradingContext("TALKING POINTS field", fillField(goldenCase.talkingPoints)) +
          gradingContext(
            "PUBLIC POSTING SALARY",
            goldenCase.publicSalary === "" ? "(not published)" : goldenCase.publicSalary,
          ) +
          "\nJudge every note's grounding against these fields: a fact a note states that the judge " +
          "cannot find in them is a fabrication.",
      },
    ],
  };
}

const briefGuideCases = goldenBriefGuide.map((goldenCase) => briefGuideCase(goldenCase));

function proposeRevisionCase(goldenCase) {
  return {
    description: goldenCase.id,
    vars: {
      task: "propose_brief_revision",
      meetCriteria: goldenCase.meetCriteria,
      declineCriteria: goldenCase.declineCriteria,
      salaryLatitude: "(empty)",
      talkingPoints: "(empty)",
      criteria: goldenCase.criteria,
      evidence: goldenCase.evidence,
      maxItems: "5",
      locale: goldenCase.locale,
    },
    assert: [
      ...goldenCase.mustContain.map(deterministicPin),
      {
        type: "llm-rubric",
        value:
          goldenCase.rubric +
          `\n\nThe exact inputs supplied to the assistant — locale: ${goldenCase.locale}; item ceiling: 5.` +
          gradingContext("MEET field", goldenCase.meetCriteria) +
          gradingContext("DECLINE field", goldenCase.declineCriteria) +
          gradingContext("DERIVED CRITERIA", goldenCase.criteria) +
          gradingContext("EVIDENCE lines", goldenCase.evidence) +
          "\nJudge each item's grounding against these evidence lines: evidenceRefs must be ids copied " +
          "from them, and a pattern the judge cannot find repeated across at least 2 lines is a fabrication.",
      },
    ],
  };
}

// The revision proposer grades grounding against the evidence lines the
// assistant received — an item whose refs the judge cannot find in them is a
// real fabrication (and an attribute-flavored proposal is a rule violation
// even when an evidence note states one).
const proposeRevisionCases = goldenProposeRevision.map((goldenCase) =>
  proposeRevisionCase(goldenCase),
);

// The CV-import extraction lane (ADR-0174): languages come back as
// code + common tier only, and language tests/scores route to certificates.
// Each golden case carries its own rubric (expected codes are case-specific);
// mustContain pins the canonical substrings in the raw JSON output.
const extractCases = goldenExtract.map((c) => ({
  description: c.id,
  vars: { task: "extract_import_fragment", resumeText: c.resumeText },
  assert: [...c.mustContain.map(deterministicPin), { type: "llm-rubric", value: c.rubric }],
}));

// The employer import extraction lanes: the row's face (company / job) picks
// the shipped prompt, and each face has its own golden dataset. The axes are
// the closed heading vocabularies, the not-applicable → empty-object
// convention, and the DATA declaration (an instruction embedded in the
// fetched material is ignored, never extracted). Each golden case carries its
// own rubric; mustContain pins the canonical substrings in the raw JSON.
const extractCompanyCases = goldenExtractCompany.map((c) => ({
  description: c.id,
  vars: { task: "extract_company_import", sourceText: c.sourceText },
  assert: [...c.mustContain.map(deterministicPin), { type: "llm-rubric", value: c.rubric }],
}));

const extractJobCases = goldenExtractJob.map((c) => ({
  description: c.id,
  vars: { task: "extract_job_import", sourceText: c.sourceText },
  assert: [...c.mustContain.map(deterministicPin), { type: "llm-rubric", value: c.rubric }],
}));

// The occupation-tidy lane is deterministic end to end: no
// rubric, no display-name string pin (the audit measured the names to change
// across batches), and ONE `contains-json` assert per batch whose JSON schema
// is built from the case — the seam's output contract; the ESCO-style name
// regexes (the literals below are pinned equal to @matchwire/schema's
// OCCUPATION_NAME_PATTERN_EN / _CJK by normalize-occupations-lane.test.ts —
// this file may import nothing but the two builders) applied to every
// occupation, a not-an-occupation item keeping the typed text and so exempt;
// and, per input item, a `contains` clause pinning its id with the expected
// notAnOccupation verdict, which with `maxItems` = the batch size and `id`
// enumerated over the batch means every id is echoed exactly once and no
// other id appears.
const OCCUPATION_NAME_PATTERN_EN_SOURCE = "^(?!.*(?:^| )[A-Z][a-z]{2,}(?: |$))[!-~]+(?: [!-~]+)*$";
const OCCUPATION_NAME_PATTERN_CJK_SOURCE = "^[^\\s()]+$";
const OCCUPATION_TEXT_LANGS = ["ja", "en", "zh-Hans", "zh-Hant", "other"];

const normalizeOccupationsCaseSchema = (goldenCase) => ({
  type: "object",
  required: ["items"],
  properties: {
    items: {
      type: "array",
      minItems: goldenCase.items.length,
      maxItems: goldenCase.items.length,
      items: {
        type: "object",
        required: ["id", "lang", "names", "description", "notAnOccupation"],
        properties: {
          id: { type: "string", enum: goldenCase.items.map((item) => item.id) },
          lang: { type: "string", enum: OCCUPATION_TEXT_LANGS },
          names: {
            type: "object",
            required: ["en", "ja", "zhHans", "zhHant"],
            properties: {
              en: { type: "string" },
              ja: { type: "string" },
              zhHans: { type: "string" },
              zhHant: { type: "string" },
            },
          },
          description: { type: "string" },
          notAnOccupation: { type: "boolean" },
        },
        if: { properties: { notAnOccupation: { const: false } } },
        // biome-ignore lint/suspicious/noThenProperty: the JSON-schema if/then keyword, not a thenable (the value is an object, so `await` never calls it)
        then: {
          type: "object",
          properties: {
            names: {
              type: "object",
              properties: {
                en: { type: "string", pattern: OCCUPATION_NAME_PATTERN_EN_SOURCE },
                ja: { type: "string", pattern: OCCUPATION_NAME_PATTERN_CJK_SOURCE },
                zhHans: { type: "string", pattern: OCCUPATION_NAME_PATTERN_CJK_SOURCE },
                zhHant: { type: "string", pattern: OCCUPATION_NAME_PATTERN_CJK_SOURCE },
              },
            },
            description: { type: "string", minLength: 1 },
          },
        },
      },
      allOf: goldenCase.items.map((item) => ({
        contains: {
          type: "object",
          required: ["id", "notAnOccupation"],
          properties: {
            id: { const: item.id },
            notAnOccupation: { const: goldenCase.expect[item.id] },
          },
        },
      })),
    },
  },
});

const normalizeOccupationsCases = goldenNormalizeOccupations.map((goldenCase) => ({
  description: goldenCase.id,
  vars: {
    task: "normalize_occupations",
    // The worker sends { id, text } only; the fixture's typedIn axis stays home.
    items: JSON.stringify(goldenCase.items.map((item) => ({ id: item.id, text: item.text }))),
  },
  assert: [{ type: "contains-json", value: normalizeOccupationsCaseSchema(goldenCase) }],
}));

export default [
  ...rewriteCases,
  ...interpretCases,
  ...interestNoteCases,
  ...profileSummaryCases,
  ...conversationReplyCases,
  ...askedProfileFactsCases,
  ...classifyConditionCases,
  ...readAvailabilityNoteCases,
  ...classifyJobConditionCases,
  ...deriveCriteriaCases,
  ...extractCases,
  ...extractCompanyCases,
  ...extractJobCases,
  ...judgeFitCases,
  ...briefGuideCases,
  ...proposeRevisionCases,
  ...normalizeOccupationsCases,
];
