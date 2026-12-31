import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { OrgDefaultsPanel, type OrgDefaultsPanelView } from "./org-defaults-panel";

/**
 * The recheck panel renders ONLY with a behind pin: the R11 head sentence,
 * value-shaped diffs (current→next side by side, wire-tint cards), the
 * override-neutralized note, ONE impact line only when the effective
 * document would move, and amber on exactly the adopt button.
 */

const ROW_A = "00000000-0000-4000-9000-000000000021";
const ROW_B = "00000000-0000-4000-9000-000000000022";
const ROW_C = "00000000-0000-4000-9000-000000000023";

function renderPanel(view: OrgDefaultsPanelView | null): string {
  const Stub = createRoutesStub([
    { path: "/jobs/:jobId/brief", Component: () => <OrgDefaultsPanel view={view} /> },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/jobs/j1/brief"]} />
    </I18nextProvider>,
  );
}

const fullView: OrgDefaultsPanelView = {
  toVersion: 3,
  changes: [
    {
      kind: "added",
      rowId: ROW_A,
      categoryLabel: "Shared decline criteria",
      currentText: null,
      nextText: "Decline passive candidates",
      unaffected: false,
    },
    {
      kind: "revised",
      rowId: ROW_B,
      categoryLabel: "Salary policy",
      currentText: "Up to 9,000,000 yen",
      nextText: "Up to 9,500,000 yen",
      unaffected: true,
    },
    {
      kind: "removed",
      rowId: ROW_C,
      categoryLabel: "Terms to avoid",
      currentText: "Pressure through comparisons",
      nextText: null,
      unaffected: false,
    },
  ],
  effectiveChanges: true,
  impact: { total: 4, positive: 2, even: 1, weak: 1 },
};

describe("org-defaults-panel", () => {
  it("omits the entire section when pin=current", () => {
    expect(renderPanel(null)).toBe("");
  });

  it("compares current and proposed wording and notes unchanged behavior for overridden rows", () => {
    const markup = renderPanel(fullView);
    expect(markup).toContain('data-testid="org-defaults-panel"');
    expect(markup).toContain(
      "全社既定が変わりました。反映するまで、この求人には以前の既定が効き続けます。",
    );
    expect(markup).toContain(`data-testid="org-defaults-change-${ROW_A}"`);
    expect(markup).toContain("追加された行");
    expect(markup).toContain("Decline passive candidates");
    expect(markup).toContain("文言が変わった行");
    expect(markup).toContain("現行");
    expect(markup).toContain("Up to 9,000,000 yen");
    expect(markup).toContain("Up to 9,500,000 yen");
    expect(markup).toContain("削除された行");
    expect(markup).toContain(`data-testid="org-defaults-unaffected-${ROW_B}"`);
    expect(markup).toContain("この求人では上書き済みのため変更なし");
    expect(markup).not.toContain(`data-testid="org-defaults-unaffected-${ROW_A}"`);
    // The impact line carries the real counts.
    expect(markup).toContain('data-testid="org-defaults-impact"');
    expect(markup).toContain(
      "照合中の候補者4人が新しい既定で再判定されます。現在は前向き2人・五分1人・弱め1人です。",
    );
  });

  it("reserves amber for Apply and uses neutral wire-tint for difference cards", () => {
    const markup = renderPanel(fullView);
    expect(markup).toContain('data-testid="org-defaults-adopt"');
    expect(markup).toContain("反映して新しい版にする");
    const adoptAt = markup.indexOf('data-testid="org-defaults-adopt"');
    const buttonOpen = markup.lastIndexOf("<button", adoptAt);
    expect(markup.slice(buttonOpen, adoptAt)).toContain("amber");
    // No amber before the button region (cards and head stay neutral).
    expect(markup.slice(0, buttonOpen)).not.toContain("amber");
  });

  it("offers Apply without an impact row when pending changes leave behavior unchanged", () => {
    const markup = renderPanel({ ...fullView, effectiveChanges: false, impact: null });
    expect(markup).not.toContain('data-testid="org-defaults-impact"');
    expect(markup).toContain('data-testid="org-defaults-adopt"');
  });
});
