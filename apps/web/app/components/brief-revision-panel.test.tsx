// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { enTestInstance, jaTestInstance } from "../i18n/test-instance";
import jaJobs from "../locales/ja/jobs.json";
import { BriefRevisionPanel, type BriefRevisionView } from "./brief-revision-panel";

const DECLINE_ENTRY_ID = "0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01";
const EVALUATION_ENTRY_ID = "1b7a4c58-2f6e-4d19-b0a4-3c9e57d2af02";

const question = "Have you been on call recently?";
const revision: BriefRevisionView = {
  proposalId: "7e3f2a10-6c5d-4b8e-8f2a-1d2e3f4a5b06",
  generationLocale: "ja",
  briefMoved: false,
  impact: { total: 4, positive: 1, even: 1, weak: 2 },
  items: [
    {
      id: "meet_add-1",
      kind: "meet_add",
      currentText: null,
      proposedText: "Meet candidates who have operated SaaS products.",
      rationale: "Repeated declines cite insufficient operations experience.",
      evidence: {
        declineCount: 2,
        evaluationCount: 1,
        missingCount: 1,
        entries: [
          {
            id: DECLINE_ENTRY_ID,
            source: "decline",
            label: "requirements_unmet",
            note: "Lacks operations experience",
            date: "2026-07-30",
          },
          {
            id: EVALUATION_ENTRY_ID,
            source: "evaluation",
            label: "B",
            note: "Little detail about operations",
            date: "2026-07-31",
          },
        ],
      },
    },
    {
      id: "decline_rephrase-1",
      kind: "decline_rephrase",
      currentText: "Decline candidates with only contract development experience.",
      proposedText:
        "Ask candidates with only contract development experience about interest in our product.",
      rationale: "All candidates from contract firms receive declines.",
      evidence: { declineCount: 2, evaluationCount: 0, missingCount: 0, entries: [] },
    },
    {
      id: "question_add-1",
      kind: "question_add",
      currentText: null,
      proposedText: question,
      rationale: "Decisions differ when interviews omit operations experience.",
      evidence: { declineCount: 0, evaluationCount: 2, missingCount: 0, entries: [] },
    },
  ],
};

/** The one <button> tag carrying the testid (the class list's `disabled:` variants stay out of the way). */
function buttonTag(markup: string, testid: string): string {
  return markup.split("<button").find((tag) => tag.includes(`data-testid="${testid}"`)) ?? "";
}

function renderPanel(view: BriefRevisionView | null, i18n = jaTestInstance()): string {
  const Stub = createRoutesStub([
    { path: "/", Component: () => <BriefRevisionPanel revision={view} /> },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

function expectKindLabeledItemCards(markup: string) {
  expect(markup).toContain('data-testid="brief-revision-item-meet_add-1"');
  expect(markup).toContain("会う基準への追記");
  expect(markup).toContain("見送る条件の表現修正");
  expect(markup).toContain("確認質問の追加");
}

describe("BriefRevisionPanel", () => {
  it("omits the section entirely when nothing is pending", () => {
    expect(renderPanel(null)).toBe("");
  });

  it("shows pending changes, evidence count and details, affected rows, a checked box and an amber approval button", () => {
    const markup = renderPanel(revision);
    expect(markup).toContain('data-testid="brief-revision-panel"');
    expect(markup).toContain("ブリーフ改訂の提案");
    expect(markup).toContain(
      "照合中の候補者4人が新基準で再判定されます。現在は前向き1人・五分1人・弱め2人です。",
    );
    expectKindLabeledItemCards(markup);
    expect(markup).toContain("Decline candidates with only contract development experience.");
    expect(markup).toContain(
      "Ask candidates with only contract development experience about interest in our product.",
    );
    const english = renderPanel(revision, enTestInstance());
    expect(english).toContain("New interview question");
    const preview = new DOMParser().parseFromString(english, "text/html");
    const proposal = preview.querySelector(
      '[data-testid="brief-revision-item-question_add-1"] [lang="ja"]',
    );
    const expectedQuestion = `面談で確認: ${question}`;
    expect(proposal?.textContent).toBe(expectedQuestion);
    expect(markup).toContain(expectedQuestion);
    expect(markup).toContain("見送り2件・評価1件が背景");
    expect(markup).toContain(`data-testid="brief-revision-evidence-entry-${DECLINE_ENTRY_ID}"`);
    expect(markup).toContain("見送り（要件）");
    expect(markup).toContain("評価B");
    expect(markup).toContain("削除済みの記録1件");
    expect(markup).toContain("Repeated declines cite insufficient operations experience.");
    const checkboxes = markup.match(/type="checkbox"[^>]*checked/g) ?? [];
    expect(checkboxes).toHaveLength(3);
    expect(markup).toContain('data-testid="brief-revision-approve"');
    expect(markup).toContain("承認して新しい版にする");
    expect(buttonTag(markup, "brief-revision-approve")).not.toContain('disabled=""');
    // Amber rides ONLY through Button intent="human-decision" (the design
    // guard's allowlist) — asserting the wording next to the decision button
    // is the §9 pairing; the tint itself is the Button primitive's contract.
    expect(markup).toContain('data-testid="brief-revision-dismiss"');
    expect(markup).not.toContain('data-testid="brief-revision-dismiss-confirm"');
  });

  it("explains brief_moved and disables approval while allowing rejection", () => {
    const markup = renderPanel({ ...revision, briefMoved: true });
    expect(markup).toContain('data-testid="brief-revision-moved"');
    expect(markup).toContain("ブリーフが更新されたため、次回の自動更新で提案を作り直します。");
    expect(buttonTag(markup, "brief-revision-approve")).toContain('disabled=""');
    expect(buttonTag(markup, "brief-revision-dismiss")).not.toContain('disabled=""');
  });
});

describe("shows only the completion sentence in the approval banner (AC5, D-216 (e))", () => {
  it("ends brief.revision.approved with confirmation and accepts no revision number", () => {
    expect(jaJobs.brief.revision.approved).toBe("承認しました。");
    expect(jaJobs.brief.revision.approved).not.toContain("{version}");
  });
});
