import { briefGuideResultSchema, JOB_BRIEF_GUIDE_POINTS } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { BriefGuidePanel } from "./brief-guide-panel";

/**
 * The guide panel is advisory: five fixed rows with neutral status chips and
 * grounded notes, a running line while the fetcher flies, and a
 * guide-unavailable banner plus manual re-run when the LLM failed — the
 * saved state is never represented as lost.
 */

const guide = briefGuideResultSchema.parse({
  points: JOB_BRIEF_GUIDE_POINTS.map((point) => ({
    point,
    status: point === "declineSafe" ? "attention" : point === "salaryConsistent" ? "unknown" : "ok",
    note: `${point} assessment`,
  })),
});

function renderPanel(props: Partial<Parameters<typeof BriefGuidePanel>[0]> = {}): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <BriefGuidePanel
        running={false}
        rerunPressed={false}
        guide={guide}
        error={null}
        onRerun={() => {}}
        {...props}
      />
    </I18nextProvider>,
  );
}

describe("BriefGuidePanel", () => {
  it("shows five ordered status and note pairs with a neutral attention chip and no amber wording", () => {
    const markup = renderPanel();
    const positions = JOB_BRIEF_GUIDE_POINTS.map((point) =>
      markup.indexOf(`data-testid="tell-guide-point-${point}"`),
    );
    for (const at of positions) expect(at).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(markup).toContain("見送る条件に使ってはいけない基準が混じっていないか");
    expect(markup).toContain("見直す価値あり");
    expect(markup).toContain("declineSafe assessment");
    expect(markup).not.toContain("amber");
    // The manual re-run stays available alongside results.
    expect(markup).toContain('data-testid="tell-guide-rerun"');
  });

  it("shows the running row and disables retry during execution", () => {
    const markup = renderPanel({ running: true, guide: null });
    expect(markup).toContain('data-testid="tell-guide-running"');
    const at = markup.indexOf('data-testid="tell-guide-rerun"');
    expect(markup.slice(markup.lastIndexOf("<button", at), markup.indexOf(">", at))).toContain(
      "disabled",
    );
  });

  it("explains that the guide is unavailable but saved data remains and offers manual retry on failure", () => {
    const markup = renderPanel({
      guide: null,
      error: "The guide could not be generated. Your brief is saved as is",
    });
    expect(markup).toContain('data-testid="tell-guide-error"');
    expect(markup).toContain("Your brief is saved as is");
    expect(markup).toContain('data-testid="tell-guide-rerun"');
    expect(markup).not.toContain('data-testid="tell-guide-points"');
  });
});
