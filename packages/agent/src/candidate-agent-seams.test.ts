import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// A second prompt would split the rules against fabrication. The call uses the fast model to
// limit cost.

const here = dirname(fileURLToPath(import.meta.url));
// Ignore examples in comments when looking for calls.
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const read = (file: string) => withoutComments(readFileSync(join(here, file), "utf8"));

const source = read("draft-conversation-reply.ts");

describe("candidate drafting boundaries", () => {
  it("the reply seam grows no second application-message prompt (AC11)", () => {
    expect(source).not.toMatch(/\bapplication message\b/i);
  });

  it("the reply seam stays on the fast role — the spend ceiling is structural", () => {
    expect(source).toMatch(/modelFor\("fast"\)/);
    expect(source).not.toMatch(/modelFor\("(chat|reasoning)"\)/);
  });

  it("the reply seam stays DB-free (nothing is persisted at this layer)", () => {
    expect(source).not.toMatch(/@matchwire\/db/);
  });
});
