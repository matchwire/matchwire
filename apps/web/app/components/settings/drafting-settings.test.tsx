import { DEFAULT_DRAFTING_INSTRUCTIONS } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { DraftingSettings, type DraftingSettingsData } from "./drafting-settings";

const data: DraftingSettingsData = {
  instructions: {
    match: {
      instruction: "Use a polite tone and mention one goal after joining.",
      isDefault: false,
    },
    outreach: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja, isDefault: true },
  },
  defaults: {
    match: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja,
    outreach: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja,
  },
};

function render(): string {
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => <DraftingSettings data={data} action="/api/settings-drafting" />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

describe("drafting preferences tab (AC9)", () => {
  it("orders responses to matches before proactive outreach under the drafting heading", () => {
    const markup = render();
    const title = markup.indexOf("下書きの書き方");
    const match = markup.indexOf("マッチに答えるとき</h3>");
    const outreach = markup.indexOf("自分から伝えるとき</h3>");
    expect(title).toBeGreaterThan(-1);
    expect(match).toBeGreaterThan(title);
    expect(outreach).toBeGreaterThan(match);
    expect(markup).toContain('data-testid="drafting-section-match"');
    expect(markup).toContain('data-testid="drafting-section-outreach"');
  });

  it("labels each textarea and initializes it with personal text or the default", () => {
    const markup = render();
    const matchStart = markup.indexOf('data-testid="drafting-match"');
    const matchTag = markup.slice(markup.lastIndexOf("<textarea", matchStart), matchStart);
    expect(matchTag).toContain('aria-label="マッチに答えるときの指示"');
    expect(matchTag).toContain('maxLength="1000"');
    const matchClose = markup.indexOf("</textarea>", matchStart);
    expect(markup.slice(matchStart, matchClose)).toContain(
      "Use a polite tone and mention one goal after joining.",
    );
    const outreachStart = markup.indexOf('data-testid="drafting-outreach"');
    const outreachTag = markup.slice(markup.lastIndexOf("<textarea", outreachStart), outreachStart);
    expect(outreachTag).toContain('aria-label="自分から伝えるときの指示"');
    const outreachClose = markup.indexOf("</textarea>", outreachStart);
    expect(markup.slice(outreachStart, outreachClose)).toContain(
      DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja,
    );
  });

  it("provides primary Save and outlined Reset without extra explanations in each section", () => {
    const markup = render();
    for (const moment of ["match", "outreach"]) {
      const save = markup.indexOf(`data-testid="drafting-save-${moment}"`);
      expect(markup.slice(save, markup.indexOf("</button>", save))).toContain("保存する");
      const reset = markup.indexOf(`data-testid="drafting-reset-${moment}"`);
      expect(markup.slice(reset, markup.indexOf("</button>", reset))).toContain("既定に戻す");
    }
    // Names and the default text explain the field — no <p> of prose.
    expect(markup).not.toContain("<p");
  });
});
