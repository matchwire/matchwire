import {
  BASICS_SUMMARY_MAX_LENGTH,
  COMPANY_INTRO_MAX_LENGTH,
  JOB_BRIEF_FIELD_MAX_LENGTH,
  JOB_DESCRIPTION_MAX_LENGTH,
  RESUME_ENTRY_TEXT_MAX_LENGTH,
} from "@matchwire/schema";
import type { LlmSpendLane, LlmSpendSeam } from "@matchwire/db";
import { CANDIDATE_PROFILE_VERSION, MESSAGE_BODY_MAX_LENGTH } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import {
  draftChatReplyText,
  draftMatchNoteText,
  type RewriteDeps,
  rewriteFieldContext,
  rewriteText,
} from "./rewrite.server";

/** The seam renders the prompt and attaches mandatory per-call telemetry. */

type GenerateOptions = {
  prompt?: string;
  experimental_telemetry?: { functionId?: string; metadata?: Record<string, unknown> };
};

/**
 * The spend ledger's seam as a counter (ADR-0199): every model call this
 * file makes runs inside it, so each test's `lanes` is the rows the press
 * would have landed — one per attempt, the failing attempt included.
 */
function fakeSpend(): { spend: LlmSpendSeam; lanes: LlmSpendLane[] } {
  const lanes: LlmSpendLane[] = [];
  const spend: LlmSpendSeam = async (lane, fn) => {
    try {
      return await fn();
    } finally {
      lanes.push(lane);
    }
  };
  return { spend, lanes };
}

function fakeGenerate(text: string): {
  deps: RewriteDeps;
  calls: () => GenerateOptions[];
  lanes: LlmSpendLane[];
} {
  const generate = vi.fn(async (_options: unknown) => ({ text }));
  const { spend, lanes } = fakeSpend();
  return {
    deps: { generate: generate as unknown as RewriteDeps["generate"], spend },
    calls: () => generate.mock.calls.map((call) => call[0] as unknown as GenerateOptions),
    lanes,
  };
}

describe("rewriteText", () => {
  it("beautify: renders the prompt without an instruction and trims the result", async () => {
    const { deps, calls } = fakeGenerate("  polished text  ");
    const result = await rewriteText(
      { kind: "beautify", field: "work.summary", text: "raw text", fieldContext: "CTX" },
      deps,
    );
    expect(result).toEqual({ kind: "rewritten", text: "polished text" });
    const [options] = calls();
    expect(options?.prompt).toContain("raw text");
    expect(options?.prompt).toContain("CTX");
    expect(options?.prompt).not.toContain("Instruction from the writer");
  });

  it("instructed: the instruction reaches the prompt", async () => {
    const { deps, calls } = fakeGenerate("ok");
    const result = await rewriteText(
      {
        kind: "instructed",
        field: "work.summary",
        text: "raw text",
        instruction: "INSTRUCTION_MARKER",
        fieldContext: "CTX",
      },
      deps,
    );
    expect(result).toEqual({ kind: "rewritten", text: "ok" });
    const [options] = calls();
    expect(options?.prompt).toContain("Instruction from the writer");
    expect(options?.prompt).toContain("INSTRUCTION_MARKER");
  });

  it("always passes experimental_telemetry with functionId rewrite-field + kind/field metadata", async () => {
    const { deps, calls } = fakeGenerate("ok");
    await rewriteText(
      { kind: "beautify", field: "work.summary", text: "t", fieldContext: "CTX" },
      deps,
    );
    const [options] = calls();
    expect(options?.experimental_telemetry?.functionId).toBe("rewrite-field");
    expect(options?.experimental_telemetry?.metadata).toMatchObject({
      kind: "beautify",
      field: "work.summary",
    });
  });
});

describe("rewriteText on the spend ledger", () => {
  const beautify = {
    kind: "beautify" as const,
    field: "work.summary",
    text: "t",
    fieldContext: "CTX",
  };

  it("beautify: one call, one row on `rewrite`", async () => {
    const { deps, lanes } = fakeGenerate("ok");
    await rewriteText(beautify, deps);
    expect(lanes).toEqual(["rewrite"]);
  });

  it("instructed: one call, one row on `rewrite`", async () => {
    const { deps, lanes } = fakeGenerate("ok");
    await rewriteText(
      {
        kind: "instructed",
        field: "work.summary",
        text: "t",
        instruction: "Briefly",
        fieldContext: "CTX",
      },
      deps,
    );
    expect(lanes).toEqual(["rewrite"]);
  });

  it("an over-ceiling result regenerates once — TWO attempts, two rows", async () => {
    const texts = ["a".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH + 1), "Short text"];
    const generate = vi.fn(async () => ({ text: texts.shift() ?? "" }));
    const { spend, lanes } = fakeSpend();
    await rewriteText(beautify, {
      generate: generate as unknown as RewriteDeps["generate"],
      spend,
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(lanes).toEqual(["rewrite", "rewrite"]);
  });

  it("a failing call is still one attempt: the row lands, then the failure propagates", async () => {
    const generate = vi.fn(async () => {
      throw new Error("provider down");
    });
    const { spend, lanes } = fakeSpend();
    await expect(
      rewriteText(beautify, { generate: generate as unknown as RewriteDeps["generate"], spend }),
    ).rejects.toThrow("provider down");
    expect(lanes).toEqual(["rewrite"]);
  });

  it("a ledger the database cannot take fails the press the way the model would (the action's 502)", async () => {
    const { deps } = fakeGenerate("ok");
    await expect(
      rewriteText(beautify, {
        ...deps,
        spend: async () => {
          throw new Error("ledger unreachable");
        },
      }),
    ).rejects.toThrow("ledger unreachable");
  });
});

describe("draftMatchNoteText and draftChatReplyText on the spend ledger", () => {
  const profile = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } };
  const noteInput = {
    jobTitle: "SRE",
    orgName: "Aoba Instruments Ltd.",
    postingDescription: "Run the platform.",
    profile,
    locale: "ja",
    instruction: "Politely",
  };
  const replyInput = {
    messages: [{ speaker: "company" as const, body: "Do you use English at work?" }],
    orgName: "Aoba Instruments Ltd.",
    topic: { kind: "job" as const, jobTitle: "SRE" },
    profile,
    locale: "ja",
  };

  it("a note draft: one row, the draft returned", async () => {
    const { spend, lanes } = fakeSpend();
    await expect(
      draftMatchNoteText(noteInput, { generate: async () => "A brief note.", spend }),
    ).resolves.toBe("A brief note.");
    expect(lanes).toEqual(["draft_request"]);
  });

  it("a note draft the generator could not write (empty, or thrown) is still one row and `null`", async () => {
    const empty = fakeSpend();
    await expect(
      draftMatchNoteText(noteInput, { generate: async () => "", spend: empty.spend }),
    ).resolves.toBeNull();
    expect(empty.lanes).toEqual(["draft_request"]);

    const thrown = fakeSpend();
    await expect(
      draftMatchNoteText(noteInput, {
        generate: async () => {
          throw new Error("provider down");
        },
        spend: thrown.spend,
      }),
    ).resolves.toBeNull();
    expect(thrown.lanes).toEqual(["draft_request"]);
  });

  it("a chat reply draft: one row on the same lane, `null` on the generator's own degrade too", async () => {
    const written = fakeSpend();
    await expect(
      draftChatReplyText(replyInput, {
        generate: async () => "I use it.",
        spend: written.spend,
      }),
    ).resolves.toBe("I use it.");
    expect(written.lanes).toEqual(["draft_request"]);

    const degraded = fakeSpend();
    await expect(
      draftChatReplyText(replyInput, { generate: async () => "", spend: degraded.spend }),
    ).resolves.toBeNull();
    expect(degraded.lanes).toEqual(["draft_request"]);
  });
});

/**
 * A first-line `FACT_NEEDED:` sentinel selects the `fact_needed` union arm.
 * Other placements remain ordinary rewrites; the action supplies any fallback
 * for an empty question.
 */
describe("rewriteText sentinel parsing", () => {
  const instructedInput = {
    kind: "instructed" as const,
    field: "work.summary" as const,
    text: "Body",
    instruction: "Add figures",
    fieldContext: "CTX",
  };

  it("a FACT_NEEDED: first line → { kind: 'fact_needed', question }", async () => {
    const { deps } = fakeGenerate(
      "FACT_NEEDED: The original text has no figure. Do you know the improvement rate?",
    );
    await expect(rewriteText(instructedInput, deps)).resolves.toEqual({
      kind: "fact_needed",
      question: "The original text has no figure. Do you know the improvement rate?",
    });
  });

  it("surrounding whitespace around the sentinel line still parses", async () => {
    const { deps } = fakeGenerate("  FACT_NEEDED:   Are there any figures for scale?  ");
    await expect(rewriteText(instructedInput, deps)).resolves.toEqual({
      kind: "fact_needed",
      question: "Are there any figures for scale?",
    });
  });

  it("a bare sentinel (empty question) → question: '' (fallback lives in the action)", async () => {
    const { deps } = fakeGenerate("FACT_NEEDED:");
    await expect(rewriteText(instructedInput, deps)).resolves.toEqual({
      kind: "fact_needed",
      question: "",
    });
  });

  it("treats FACT_NEEDED: after the first line as an ordinary rewrite", async () => {
    const body = "Revised text.\nFACT_NEEDED: This is part of the text.";
    const { deps } = fakeGenerate(body);
    await expect(rewriteText(instructedInput, deps)).resolves.toEqual({
      kind: "rewritten",
      text: body,
    });
  });

  it("beautify NEVER parses the sentinel — a sentinel-looking output stays rewritten", async () => {
    const { deps } = fakeGenerate("FACT_NEEDED: looks like a sentinel");
    await expect(
      rewriteText(
        { kind: "beautify", field: "work.summary", text: "t", fieldContext: "CTX" },
        deps,
      ),
    ).resolves.toEqual({ kind: "rewritten", text: "FACT_NEEDED: looks like a sentinel" });
  });
});

/**
 * Output-ceiling discipline (ADR-0153): the seam re-generates once with a
 * strengthened instruction on an over-ceiling result, then fails — it never
 * truncates and never returns text the save boundary would reject.
 */
describe("rewriteText output ceiling", () => {
  const beautifyInput = {
    kind: "beautify" as const,
    field: "work.summary" as const,
    text: "raw",
    fieldContext: "CTX",
  };

  function fakeGenerateSequence(texts: string[]): {
    deps: RewriteDeps;
    calls: () => GenerateOptions[];
  } {
    const generate = vi.fn(async (_options: unknown) => {
      const text = texts.shift();
      if (text === undefined) throw new Error("fake generate exhausted");
      return { text };
    });
    return {
      deps: { generate: generate as unknown as RewriteDeps["generate"], spend: fakeSpend().spend },
      calls: () => generate.mock.calls.map((call) => call[0] as unknown as GenerateOptions),
    };
  }

  it("over → regenerates once with a strengthened prompt and returns the fitting retry", async () => {
    const over = "a".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH + 1);
    const { deps, calls } = fakeGenerateSequence([over, "Revised short text"]);
    await expect(rewriteText(beautifyInput, deps)).resolves.toEqual({
      kind: "rewritten",
      text: "Revised short text",
    });
    const options = calls();
    expect(options).toHaveLength(2);
    expect(options[1]?.prompt).toContain(`within ${RESUME_ENTRY_TEXT_MAX_LENGTH} characters`);
    // Prefix stability: the retry prompt extends the first prompt.
    expect(options[1]?.prompt?.startsWith(options[0]?.prompt ?? "")).toBe(true);
  });

  it("over twice → throws (the action maps it to the existing 502), never truncates", async () => {
    const over = "a".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH + 1);
    const { deps, calls } = fakeGenerateSequence([over, `${over}!`]);
    await expect(rewriteText(beautifyInput, deps)).rejects.toThrow("exceeded");
    expect(calls()).toHaveLength(2);
  });

  it("exactly at the ceiling passes without a retry", async () => {
    const atCeiling = "€".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH);
    const { deps, calls } = fakeGenerateSequence([atCeiling]);
    await expect(rewriteText(beautifyInput, deps)).resolves.toEqual({
      kind: "rewritten",
      text: atCeiling,
    });
    expect(calls()).toHaveLength(1);
  });

  it("a fact_needed answer is exempt — the question is not field text", async () => {
    const longQuestion = `FACT_NEEDED: ${"Quality".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH + 10)}`;
    const { deps, calls } = fakeGenerateSequence([longQuestion]);
    const result = await rewriteText(
      {
        kind: "instructed",
        field: "work.summary",
        text: "Body",
        instruction: "Instruction",
        fieldContext: "CTX",
      },
      deps,
    );
    expect(result.kind).toBe("fact_needed");
    expect(calls()).toHaveLength(1);
  });
});

function expectMessageReplyContext() {
  expect(rewriteFieldContext("message.reply")).toContain("reply from the hiring team");
  expect(rewriteFieldContext("message.reply")).toContain("never add new facts");
  expect(rewriteFieldContext("message.reply")).toContain(
    `within ${MESSAGE_BODY_MAX_LENGTH} characters`,
  );
}

describe("rewriteFieldContext", () => {
  it("knows work.summary and refuses unknown fields (closed vocabulary)", () => {
    expect(rewriteFieldContext("work.summary")).toContain("work achievements");
    expect(rewriteFieldContext("basics.label")).toBeUndefined();
    expectMessageReplyContext();
  });

  it("every field's context carries its destination ceiling (ADR-0153)", () => {
    expect(rewriteFieldContext("work.summary")).toContain(
      `${RESUME_ENTRY_TEXT_MAX_LENGTH} characters`,
    );
    expect(rewriteFieldContext("job.description")).toContain(
      `${JOB_DESCRIPTION_MAX_LENGTH} characters`,
    );
    expect(rewriteFieldContext("company.intro")).toContain(
      `${COMPANY_INTRO_MAX_LENGTH} characters`,
    );
    expect(rewriteFieldContext("job.tell.meetCriteria")).toContain(
      `${JOB_BRIEF_FIELD_MAX_LENGTH} characters`,
    );
  });

  it("knows basics.summary and its context carries the length ceiling", () => {
    const context = rewriteFieldContext("basics.summary");
    expect(context).toContain("self-introduction");
    expect(context).toContain(`${BASICS_SUMMARY_MAX_LENGTH} characters`);
  });

  it("knows all six employer fields and keeps the vocabulary closed", () => {
    expect(rewriteFieldContext("company.intro")).toContain("company introduction");
    expect(rewriteFieldContext("job.description")).toContain("job description");
    for (const name of [
      "meetCriteria",
      "declineCriteria",
      "salaryLatitude",
      "talkingPoints",
    ] as const) {
      expect(rewriteFieldContext(`job.tell.${name}`)).toContain("never shown to candidates");
    }
    // Neighbours of the new ids stay refused — additions, not a prefix rule.
    expect(rewriteFieldContext("job.tell")).toBeUndefined();
    expect(rewriteFieldContext("job.tell.other")).toBeUndefined();
    expect(rewriteFieldContext("job.title")).toBeUndefined();
    expect(rewriteFieldContext("company.facts")).toBeUndefined();
  });

  it("prototype keys do not leak inherited values past the vocabulary", () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(rewriteFieldContext(key)).toBeUndefined();
    }
  });
});
