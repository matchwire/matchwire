import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DECISION_DOT_CLASS, FunnelStrip, type FunnelStage } from "./funnel-strip";

/**
 * FunnelStrip renders the direction.md funnel (12→8→5→2→1),
 * labels/counts neutral (26px stat step), the decision stage alone carries
 * the §9-① dot — its class imported from funnel-strip.tsx (allowlisted),
 * never written here.
 */

const STAGES: FunnelStage[] = [
  { key: "applied", label: "Applied", count: 12 },
  { key: "screening_passed", label: "Screened", count: 8 },
  { key: "interviewing", label: "Interviewing", count: 5 },
  { key: "offered", label: "Offered", count: 2 },
  { key: "accepted", label: "Accepted", count: 1, sub: "This month", decision: true },
];

describe("FunnelStrip", () => {
  it("renders five connected stages with neutral 26px counts", () => {
    const markup = renderToStaticMarkup(<FunnelStrip stages={STAGES} />);
    for (const stage of STAGES) {
      expect(markup).toContain(stage.label);
    }
    expect(markup).toContain("text-stat");
    expect(markup).toContain(">12<");
    expect(markup).toContain(">1<");
    // The sub line sits on a stage that tints under hover: muted, never faint (§4, D-206).
    expect(markup).toContain('<span class="block text-fg-muted text-sub">This month</span>');
    expect(markup).not.toContain("text-fg-faint");
  });

  it("marks ONLY the decision stage with the §9-① dot", () => {
    // Guard the guard: an emptied constant would make both asserts vacuous.
    expect(DECISION_DOT_CLASS.length).toBeGreaterThan(0);
    const markup = renderToStaticMarkup(<FunnelStrip stages={STAGES} />);
    const decisionDotCount = markup.split(DECISION_DOT_CLASS).length - 1;
    expect(decisionDotCount).toBe(1);
    const withoutDecision = renderToStaticMarkup(
      <FunnelStrip stages={STAGES.map((stage) => ({ ...stage, decision: false }))} />,
    );
    expect(withoutDecision).not.toContain(DECISION_DOT_CLASS);
  });

  it("renders stage links only with hrefFor", () => {
    const linked = renderToStaticMarkup(
      <FunnelStrip stages={STAGES} hrefFor={(key) => `/jobs/J-102/pipeline?state=${key}`} />,
    );
    expect(linked).toContain('href="/jobs/J-102/pipeline?state=applied"');
    const link = linked.slice(linked.indexOf("<a "), linked.indexOf("</a>"));
    expect(link).toContain("hover:bg-ink-tint");
    expect(link).not.toContain("text-fg-faint");
    const plain = renderToStaticMarkup(<FunnelStrip stages={STAGES} />);
    expect(plain).not.toContain("href=");
  });
});
