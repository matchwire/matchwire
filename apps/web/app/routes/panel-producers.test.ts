import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * The source with EVERY comment stripped — block comments first, then line comments wherever they
 * start, not only at the start of a line. Each assertion below is a text match over a producer's
 * own spelling, so prose that merely NAMES the grammar satisfies one just as well as the code
 * does: a producer could be rewritten to the wrong URL while a JSDoc paragraph, or a `//` note
 * trailing the wrong line, kept this file green. Reading the code without its comments is what
 * makes these assertions a guard rather than a grep. A `//` inside a string literal is stripped
 * too; no assertion here reads one, and losing a spelling can only make this file stricter.
 */
const read = (path: string) =>
  readFileSync(join(APP, path), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

describe("limiting panel URL generation to approved views", () => {
  it("links home cards in both realms to decision panels except direct fact links (R7)", () => {
    const home = read("routes/home.tsx");
    expect(home).toContain("candidateDecisionsHref({ panel: `${entry.kind}:${entry.ref}` })");
    // The fact seat is the one exception (the frame precedent): its answers
    // post to the seat's own action, so the home door navigates straight there.
    expect(home).toContain('candidateDecisionDetailHref("fact", entry.ref)');
    expect(home).toContain("panelOpenHref(pathname, searchParams, `match:${entry.jobId}`)");
    expect(home).toContain("host={CANDIDATE_HOME_PANEL_HOST}");
  });

  it("keeps standalone deep links in conversations without generating panel parameters", () => {
    const thread = read("routes/conversation.tsx");
    expect(thread).not.toContain("panel:");
    expect(thread).not.toContain("panel=");
    // The rings stay deep links to the standalone page — first-class landing.
    expect(thread).toContain('to={candidateDecisionDetailHref("slot", slotDecisionRef)}');
    expect(thread).toContain('to={candidateDecisionDetailHref("continue", continueDecisionRef)}');
  });

  it("keeps panel parameters out of pipeline and job-view-context", () => {
    for (const path of [
      "routes/pipeline-candidacy.tsx",
      "lib/job-view-context.ts",
      "pipeline.server.ts",
    ]) {
      expect(read(path), `${path} must not produce ?panel=`).not.toContain("panel=");
    }
  });

  it("defaults DecisionCard detailHref to a standalone page unless overridden by the host", () => {
    const card = read("components/decision-card.tsx");
    // The ref is URL-encoded: a fact's identifier may carry a colon
    // or non-ASCII, while row ids and axis tokens pass through unchanged.
    expect(card).toContain("candidateDecisionDetailHref(decision.kind, decision.ref)");
    expect(card).not.toContain("panel=");
  });

  it("leaves person links to the host with a candidate room fallback in EmployerDecisionCard", () => {
    const card = read("components/employer-decision-card.tsx");
    // The card names the grammar in prose but never BUILDS a `?panel=` URL.
    expect(card).not.toContain("panelOpenHref");
    expect(card).not.toContain("?panel=${");
    expect(card).not.toContain("detailHref=");
    expect(card).toContain("`/candidates/${personId}?job=${decision.jobId}`");
  });

  it("keeps standalone routes registered for deep links", () => {
    const routes = read("routes.ts");
    expect(routes).toContain('route("decisions/:kind/:ref", "routes/decision-detail.tsx")');
    expect(routes).toMatch(
      /route\("org\/decisions\/:kind\/:ref", "routes\/decision-detail\.tsx", \{\s*id: "routes\/org-decision-detail",?\s*\}\)/,
    );
    expect(routes).toContain('route("candidates/:personId", "routes/candidate-detail.tsx")');
  });
});
