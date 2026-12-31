import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The scan finds jobs without acting on a delegation. The calls that
 * it avoids define this boundary. These checks read the scan's source, so a later
 * change that quietly pulls in an LLM, a delegation read, or an exposure log
 * fails here rather than in review.
 */

/**
 * Comments are stripped first: prose about what the scan does NOT call must
 * neither satisfy nor trip the check — only real call sites count.
 */
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

const SOURCES = ["candidate-agent-scan.ts", "../../jobs/src/candidate-agent-scan.ts"].map((file) =>
  withoutComments(readFileSync(join(dirname(fileURLToPath(import.meta.url)), file), "utf8")),
);

/**
 * Each forbidden name, with the boundary it would cross. The bare identifier
 * is checked (not `name(`), so an import alone — the shape a refactor would
 * introduce first — already fails.
 */
const FORBIDDEN = [
  ["modelFor", "no LLM in the first slice — assessment and drafting run later"],
  ["listStandingDelegations", "delegation is not a running condition (PRD state rule)"],
  ["consumeStandingDelegation", "slice ① supplies; it never acts on a delegation"],
  ["recordShownImpressions", "a scan shows nothing to anyone (ADR-0072)"],
  ["listJobsInFrameForBrowse", "the browse read writes an exposure log (ADR-0072)"],
] as const;

describe("the candidate-agent scan's boundaries (AC16)", () => {
  for (const [name, why] of FORBIDDEN) {
    it(`never reaches for ${name} — ${why}`, () => {
      for (const source of SOURCES) {
        expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
      }
    });
  }

  it("still finds the names it DOES use (the comment stripper did not eat the code)", () => {
    expect(SOURCES[0]).toMatch(/\blistPublishedJobsInFrame\b/);
    expect(SOURCES[0]).toMatch(/\brecordAgentActivityEventsIfNew\b/);
  });
});
