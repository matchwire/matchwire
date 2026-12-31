import { describe, expect, it } from "vitest";
import { FACT_NEEDED_SENTINEL, rewritePrompt } from "./rewrite";

/**
 * The wording of the rewrite discipline is not pinned here; these tests hold
 * what the callers rely on: the embedded field context, text and instruction,
 * and the `FACT_NEEDED:` sentinel the web parser matches.
 */

const FIELD_CONTEXT = "A work achievements field on a candidate profile. One or two lines.";

describe("rewritePrompt", () => {
  it("beautify: renders the field context and the text", () => {
    const out = rewritePrompt({
      kind: "beautify",
      text: "TEXT_MARKER",
      fieldContext: FIELD_CONTEXT,
    });
    expect(out).toContain(FIELD_CONTEXT);
    expect(out).toContain("TEXT_MARKER");
  });

  it("instructed: embeds the instruction and asks for the sentinel on new-fact instructions", () => {
    const out = rewritePrompt({
      kind: "instructed",
      text: "TEXT_MARKER",
      instruction: "INSTRUCTION_MARKER",
      fieldContext: FIELD_CONTEXT,
    });
    expect(out).toContain("INSTRUCTION_MARKER");
    // Instructions that require new facts yield one question on the first `FACT_NEEDED:` line.
    expect(out).toContain(`starts with "${FACT_NEEDED_SENTINEL} "`);
  });

  it("keeps the sentinel stable because the web parser matches this exact prefix", () => {
    expect(FACT_NEEDED_SENTINEL).toBe("FACT_NEEDED:");
    // beautify has NO sentinel arm — its prompt never mentions it.
    const beautify = rewritePrompt({ kind: "beautify", text: "t", fieldContext: FIELD_CONTEXT });
    expect(beautify).not.toContain(FACT_NEEDED_SENTINEL);
  });

  it("beautify: never embeds an instruction section", () => {
    const out = rewritePrompt({ kind: "beautify", text: "t", fieldContext: FIELD_CONTEXT });
    expect(out).not.toContain("Instruction from the writer");
  });

  it("beautify + instruction is rejected at the type level", () => {
    rewritePrompt({
      kind: "beautify",
      text: "t",
      fieldContext: FIELD_CONTEXT,
      // @ts-expect-error — beautify does not accept an instruction
      instruction: "boom",
    });
  });
});
