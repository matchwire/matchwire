import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { LegalRevisionViewData } from "../../auth/legal-revision-route.server";
import { jaTestInstance } from "../../i18n/test-instance";
import { classesByTestId, QUIET_EXIT_BOX } from "../../testing/tag-classes";
import { LegalRevisionCard, LegalRevisionSignOutForm } from "./legal-revision-card";

const JOB_ID = "00000000-0000-4000-8000-0000000000ab";
const TERMS_URL = "https://matchwire.ai/legal/terms";
const PRIVACY_URL = "https://matchwire.ai/legal/privacy";

const FIRST: LegalRevisionViewData = {
  metaTitle: "Consent to terms — matchwire",
  name: "Minato",
  email: "minato@example.invalid",
  mode: "consent",
  firstConsent: true,
  documents: [
    { kind: "terms", url: TERMS_URL, version: "2026-09-01" },
    { kind: "privacy", url: PRIVACY_URL, version: "2026-09-01" },
  ],
  effectiveDates: [],
  summary: null,
};

const REVISION: LegalRevisionViewData = {
  ...FIRST,
  metaTitle: "Changes to the terms and privacy policy — matchwire",
  firstConsent: false,
  effectiveDates: [
    { kind: "terms", date: "2026年10月1日" },
    { kind: "privacy", date: "2026年10月1日" },
  ],
  summary: "Article 8 now explains when we share personal data with third parties.",
};

type Props = Parameters<typeof LegalRevisionCard>[0];

function render(overrides: Partial<Props> = {}): string {
  const Stub = createRoutesStub([
    {
      path: "/legal-notice",
      Component: () => (
        <LegalRevisionCard
          data={FIRST}
          error={null}
          signOut={<span data-testid="stub-signout" />}
          testIdPrefix="legal-notice"
          {...overrides}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/legal-notice"]} />
    </I18nextProvider>,
  );
}

const text = (markup: string) => markup.replace(/<[^>]*>/g, "");

/** The element (opening tag + content up to the closing `tag`) carrying `testid`. */
function element(markup: string, testid: string, tag: string): string {
  const start = markup.lastIndexOf(`<${tag}`, markup.indexOf(`data-testid="${testid}"`));
  const end = markup.indexOf(`</${tag}>`, start);
  expect(start).toBeGreaterThan(-1);
  return markup.slice(start, end);
}

function expectAccountNameEmail(markup: string) {
  const account = element(markup, "legal-notice-account", "div");
  expect(text(account)).toContain("Minato");
  expect(text(account)).toContain("minato@example.invalid");
}

function expectDocRowLinks(markup: string, terms: string, privacy: string) {
  expect(markup.indexOf('data-testid="legal-notice-doc-terms-link"')).toBeLessThan(
    markup.indexOf('data-testid="legal-notice-doc-privacy-link"'),
  );
  for (const [row, url, name] of [
    [terms, TERMS_URL, "利用規約"],
    [privacy, PRIVACY_URL, "プライバシーポリシー"],
  ] as const) {
    expect(row).toContain(`href="${url}"`);
    expect(row).toContain('target="_blank"');
    expect(row).toContain('rel="noreferrer"');
    expect(text(row)).toContain(name);
    expect(text(row)).toContain("開く");
    expect(text(row)).toContain("（新しいタブで開きます）");
  }
}

/**
 * One row shape on every arm: the row wraps, the words start from a 96px
 * basis beside the glyph, and the right edge — one element for "open" and
 * "opened" — moves to the next line's right when that basis is not left.
 */
function expectDocRowShape(markup: string) {
  for (const kind of ["terms", "privacy"] as const) {
    const row = classesByTestId(markup, `legal-notice-doc-${kind}-link`);
    expect(row).toEqual(
      expect.arrayContaining(["flex", "flex-wrap", "items-center", "gap-x-3", "gap-y-1"]),
    );
    const [, words = "", name = ""] =
      /<\/span><span class="([^"]*)"><span class="([^"]*)">/.exec(
        element(markup, `legal-notice-doc-${kind}-link`, "a"),
      ) ?? [];
    expect(words.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "basis-24"]));
    expect(name.split(" ")).toEqual(expect.arrayContaining(["block", "wrap-break-word"]));
    expect(classesByTestId(markup, `legal-notice-doc-${kind}-state`)).toEqual(
      expect.arrayContaining(["ml-auto", "max-w-full", "flex-none"]),
    );
  }
}

function expectPlainConsentBox(markup: string) {
  expect(markup.match(/data-testid="legal-notice-consent"/g)).toHaveLength(1);
  const box = element(markup, "legal-notice-consent", "label");
  expect(text(box)).toBe("利用規約とプライバシーポリシーに同意します");
  expect(box).not.toContain("<a ");
  expect(markup).toContain('name="legalConsent"');
  // No native `required` (D-225, D-215 (c)): the empty box's sentence is the
  // app's own, in the screen's language — the client's after hydration, the
  // server's 400 without JavaScript.
  expect(element(markup, "legal-notice-consent", "input")).not.toContain("required");
  expect(markup).toContain('noValidate=""');
}

function expectPresentedSetInForm(markup: string) {
  expect(markup.match(/name="presented"/g)).toHaveLength(2);
  expect(markup).toContain('value="terms:2026-09-01"');
  expect(markup).toContain('value="privacy:2026-09-01"');
}

describe("initial consent flow (AC2)", () => {
  it("shows a heading, account, two documents, one checkbox, full-width primary action and exit without explanatory copy", () => {
    const markup = render();
    const visible = text(markup);
    // R2: the heading is the landing focus target and names the arm.
    expect(element(markup, "legal-notice-title", "h1")).toContain('tabindex="-1"');
    expect(text(element(markup, "legal-notice-title", "h1"))).toBe("ご利用にあたっての同意");
    // R3: whose act this is — name on the strong line, email beneath.
    expectAccountNameEmail(markup);
    // R4: terms then privacy, each row a door to the operator's own text.
    const terms = element(markup, "legal-notice-doc-terms-link", "a");
    const privacy = element(markup, "legal-notice-doc-privacy-link", "a");
    expectDocRowLinks(markup, terms, privacy);
    expectDocRowShape(markup);
    // The location as the person reads it: host + path, folded after slashes.
    expect(terms).toContain("matchwire.ai<span>/<wbr/>legal</span><span>/<wbr/>terms</span>");
    expect(text(terms)).not.toContain("https://");
    // The first arm has no kicker; the list still carries a name.
    expect(markup).not.toContain("legal-notice-kicker");
    expect(markup).toContain('aria-label="同意する文書"');
    // R6: one box with a plain label (no links inside), one solid full-width hand.
    expectPlainConsentBox(markup);
    // The SSR box is never disabled: the person without JavaScript still
    // consents; the disabled posture arrives after hydration.
    expect(element(markup, "legal-notice-consent", "input")).not.toMatch(/\sdisabled(?:=|\s|>)/);
    // Before hydration both rows say "open"; "opened" is a browser-side word.
    for (const kind of ["terms", "privacy"] as const) {
      expect(text(element(markup, `legal-notice-doc-${kind}-state`, "span"))).toBe(
        "開く（新しいタブで開きます）",
      );
    }
    expect(visible).not.toContain("開いた");
    const submit = element(markup, "legal-notice-submit", "button");
    expect(submit).toContain("w-full");
    expect(submit).toContain("bg-wire-solid");
    expect(text(submit)).toBe("同意して続ける");
    expect(submit).not.toMatch(/\sdisabled(?:=|\s|>)/);
    // R7: the presented set rides the form.
    expectPresentedSetInForm(markup);
    // R9: the realm's exit slot renders; the card itself has no summary band
    // and no explanatory sentence.
    expect(markup).toContain('data-testid="stub-signout"');
    expect(markup).not.toContain("legal-notice-summary");
    expect(visible).not.toContain("必要です");
    expect(visible).not.toContain("改定した文書");
    expect(markup).not.toMatch(/amber/);
  });

  it("uses fg-muted for document location and effective date over the ink-tint row hover (§4, D-206)", () => {
    const markup = render({ data: REVISION });
    for (const kind of ["terms", "privacy"] as const) {
      const row = element(markup, `legal-notice-doc-${kind}-link`, "a");
      expect(row).toContain("hover:bg-ink-tint");
      expect(row).not.toContain("text-fg-faint");
      expect(row).toContain('<span class="block break-words text-fg-muted text-sub">');
      expect(element(row, `legal-notice-effective-${kind}`, "span")).toContain(
        'class="block text-fg-muted text-sub"',
      );
    }
  });

  it("shows only the email address when the account has no display name", () => {
    const account = element(
      render({ data: { ...FIRST, name: null } }),
      "legal-notice-account",
      "div",
    );
    expect(text(account)).toBe("mminato@example.invalid");
    expect(account.match(/minato@example\.invalid/g)).toHaveLength(1);
  });

  it("uses plain agreeOne text for a single document", () => {
    const markup = render({
      data: { ...FIRST, documents: [{ kind: "privacy", url: PRIVACY_URL, version: "v1" }] },
    });
    expect(text(element(markup, "legal-notice-consent", "label"))).toBe(
      "プライバシーポリシーに同意します",
    );
    expect(markup).not.toContain("legal-notice-doc-terms-link");
  });
});

describe("displaying refusals (AC3 / AC5)", () => {
  it("links an inline error below the unchecked box with aria-describedby without a top banner", () => {
    const markup = render({ error: "Check the box to continue.", cause: "unchecked" });
    const error = element(markup, "legal-notice-error", "p");
    expect(error).toContain('role="alert"');
    expect(text(error)).toBe("Check the box to continue.");
    expect(error).toContain("text-error-text");
    const id = /id="([^"]+)"/.exec(error)?.[1];
    expect(id).toBeTruthy();
    const box = element(markup, "legal-notice-consent", "input");
    expect(box).toContain(`aria-describedby="${id}"`);
    expect(box).toContain('aria-invalid="true"');
    // The error sits after the box and before the hand.
    expect(markup.indexOf('data-testid="legal-notice-consent"')).toBeLessThan(
      markup.indexOf('data-testid="legal-notice-error"'),
    );
    expect(markup.indexOf('data-testid="legal-notice-error"')).toBeLessThan(
      markup.indexOf('data-testid="legal-notice-submit"'),
    );
    expect(markup).not.toContain("legal-notice-revised");
  });

  it("shows a banner above the documents on a concurrent revision without marking the checkbox", () => {
    const markup = render({
      error:
        "The documents were revised while this page was open. Review the latest documents and agree again.",
      cause: "revised",
    });
    const banner = element(markup, "legal-notice-revised", "div");
    expect(banner).toContain('role="alert"');
    expect(text(banner)).toContain("The documents were revised while this page was open.");
    expect(markup.indexOf('data-testid="legal-notice-revised"')).toBeLessThan(
      markup.indexOf('data-testid="legal-notice-doc-terms-link"'),
    );
    expect(markup).not.toContain("legal-notice-error");
    expect(markup).not.toContain("aria-describedby");
  });

  it("renders nothing for a null error regardless of cause", () => {
    const markup = render({ error: null, cause: "unchecked" });
    expect(markup).not.toContain("legal-notice-error");
    expect(markup).not.toContain("legal-notice-revised");
  });
});

function expectNoticeOrder(markup: string) {
  const at = (testid: string) => markup.indexOf(`data-testid="${testid}"`);
  expect(at("legal-notice-summary")).toBeLessThan(at("legal-notice-kicker"));
  expect(at("legal-notice-kicker")).toBeLessThan(at("legal-notice-doc-terms-link"));
  expect(at("legal-notice-doc-privacy-link")).toBeLessThan(at("legal-notice-consent"));
}

describe("revision flow (AC6)", () => {
  it("shows the heading, summary, revised documents, effective date, checkbox and consent action for renewed consent", () => {
    const markup = render({ data: REVISION });
    expect(text(element(markup, "legal-notice-title", "h1"))).toBe(
      "利用規約・プライバシーポリシーの改定",
    );
    expect(text(element(markup, "legal-notice-summary", "p"))).toBe(
      "Article 8 now explains when we share personal data with third parties.",
    );
    expect(element(markup, "legal-notice-summary", "p")).toContain("whitespace-pre-wrap");
    const kicker = element(markup, "legal-notice-kicker", "p");
    expect(text(kicker)).toBe("改定した文書");
    const kickerId = /id="([^"]+)"/.exec(kicker)?.[1];
    expect(markup).toContain(`aria-labelledby="${kickerId}"`);
    expect(markup).not.toContain('aria-label="同意する文書"');
    expect(text(element(markup, "legal-notice-effective-terms", "span"))).toBe(
      "効力発生日: 2026年10月1日",
    );
    expect(text(element(markup, "legal-notice-effective-privacy", "span"))).toBe(
      "効力発生日: 2026年10月1日",
    );
    // The date moves to the next line whole, and folds inside itself only in
    // a column narrower than the date.
    expect(markup).toContain(
      '効力発生日: <span class="inline-block max-w-full wrap-break-word">2026年10月1日</span>',
    );
    expect(markup).not.toContain("whitespace-nowrap");
    expectDocRowShape(markup);
    expect(markup.match(/data-testid="legal-notice-consent"/g)).toHaveLength(1);
    expect(text(element(markup, "legal-notice-submit", "button"))).toBe("同意して続ける");
    // Order: summary → kicker → rows → box.
    expectNoticeOrder(markup);
  });

  it("shows confirmation without a checkbox and dates only the relevant documents for notices", () => {
    const markup = render({
      data: {
        ...REVISION,
        mode: "notice",
        summary: null,
        effectiveDates: [{ kind: "terms", date: "2026-10-01" }],
      },
    });
    expect(markup).not.toContain("legal-notice-consent");
    expect(markup).not.toContain('name="legalConsent"');
    expect(text(element(markup, "legal-notice-submit", "button"))).toBe("確認して続ける");
    expect(markup).toContain("legal-notice-effective-terms");
    expect(markup).not.toContain("legal-notice-effective-privacy");
    expect(markup).not.toContain("legal-notice-summary");
    // The presented set still rides the confirm form (R7 covers notice too).
    expect(markup.match(/name="presented"/g)).toHaveLength(2);
    expectDocRowShape(markup);
    // No box, so the rows keep their word: "open", never "opened".
    for (const kind of ["terms", "privacy"] as const) {
      expect(text(element(markup, `legal-notice-doc-${kind}-state`, "span"))).toBe(
        "開く（新しいタブで開きます）",
      );
    }
  });
});

describe("exit (R9)", () => {
  function renderSignOut(lead: boolean): string {
    const Stub = createRoutesStub([
      {
        path: "/legal-notice",
        Component: () => (
          <LegalRevisionSignOutForm action="/stub" testId="legal-notice-signout" lead={lead} />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/legal-notice"]} />
      </I18nextProvider>,
    );
  }

  it("shows a sign-out explanation for consent and just a link for notices", () => {
    const consent = renderSignOut(true);
    expect(consent).toContain('action="/stub"');
    expect(text(consent)).toBe("同意しない場合は サインアウト");
    const notice = renderSignOut(false);
    expect(text(notice)).toBe("サインアウト");
    expect(notice).toContain('data-testid="legal-notice-signout"');
  });

  it("keeps the exit as a submit control with the same bounds and no inline-link styling in both flows (D-273)", () => {
    for (const lead of [true, false]) {
      const markup = renderSignOut(lead);
      const classes = classesByTestId(markup, "legal-notice-signout");
      for (const token of QUIET_EXIT_BOX) expect(classes, `lead=${lead}`).toContain(token);
      expect(classes).not.toContain("inline-link");
      expect(markup).toMatch(/<button type="submit"[^>]*data-testid="legal-notice-signout"/);
    }
  });
});

describe("job context on LegalRevisionCard (D-082)", () => {
  it("places public job context between the lockup and card with a return link below, leaving the card unchanged", () => {
    const markup = render({
      continuation: {
        jobId: JOB_ID,
        face: "public",
        title: "Platform Engineer",
        organizationName: "VRT Discovery Ltd.",
        publicHref: `/public/jobs/${JOB_ID}`,
      },
    });
    const context = markup.indexOf('data-testid="job-continuation-context"');
    const card = markup.indexOf('data-testid="legal-notice-submit"');
    const back = markup.indexOf('data-testid="job-continuation-back"');
    expect(context).toBeGreaterThan(-1);
    expect(context).toBeLessThan(card);
    expect(card).toBeLessThan(back);
    const visibleText = text(markup);
    expect(visibleText).toContain("この求人の続きへ");
    expect(visibleText).toContain("Platform Engineer");
    expect(visibleText).toContain("求人のページへ戻る");
    expect(markup).toContain('data-testid="stub-signout"');
    expect(markup).not.toMatch(/amber/);
  });

  it("renders neither element for null or an omitted prop as on /org/legal-notice", () => {
    for (const markup of [render({ continuation: null }), render()]) {
      expect(markup).not.toContain("job-continuation-context");
      expect(markup).not.toContain("job-continuation-back");
      expect(markup).toContain('data-testid="legal-notice-submit"');
    }
  });
});
