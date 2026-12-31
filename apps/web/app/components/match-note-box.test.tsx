import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import * as box from "./match-note-box";
import { DraftOrPolishButton, MatchNoteBox, type RedraftControl } from "./match-note-box";
import { RewriteButton, type RewriteControl } from "./rewrite-parts";

const polish = (overrides: Partial<RewriteControl> = {}): RewriteControl => ({
  busy: false,
  disabled: false,
  beautify: vi.fn(),
  instructed: vi.fn(),
  ...overrides,
});
const draft = (overrides: Partial<RedraftControl> = {}): RedraftControl => ({
  busy: false,
  run: vi.fn(),
  ...overrides,
});

function pill(value: string, controls: { polish?: RewriteControl; draft?: RedraftControl } = {}) {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <DraftOrPolishButton
        value={value}
        polish={controls.polish ?? polish({ disabled: value.trim() === "" })}
        draft={controls.draft ?? draft()}
        draftLabel="Draft a note"
        draftAriaLabel="Ask matchwire to draft a note to Acme Ltd."
        testId="box-polish"
      />
    </I18nextProvider>,
  );
}

describe("DraftOrPolishButton", () => {
  it("offers an enabled and accessibly named draft action on empty or whitespace-only input", () => {
    for (const value of ["", "  \n "]) {
      const markup = pill(value);
      expect(markup).toContain('data-mode="draft"');
      expect(markup).toContain("Draft a note");
      expect(markup).not.toContain("整える");
      expect(markup).toContain('aria-label="Ask matchwire to draft a note to Acme Ltd."');
      // The polish control is disabled on an empty box; the pill is not.
      expect(markup).not.toMatch(/<button[^>]*\sdisabled=""/);
      expect(markup).toContain('<span aria-hidden="true">✦</span>');
    }
  });

  it("retains the polish action and accessible name for nonempty input", () => {
    const markup = pill("x");
    expect(markup).toContain('data-mode="polish"');
    expect(markup).toContain("整える");
    expect(markup).not.toContain("Draft a note");
    expect(markup).toContain('aria-label="matchwireに文章を整えてもらう"');
    expect(markup).toContain('<span aria-hidden="true">✦</span>');
  });

  it("spins and disables the button during either request", () => {
    for (const markup of [
      pill("", { draft: draft({ busy: true }) }),
      pill("x", { polish: polish({ busy: true, disabled: true }) }),
      // The cross states: a draft that just landed flips the box to polish
      // mode while its own request is still revalidating, and an undo can
      // empty the box while a polish is in flight.
      pill("x", { draft: draft({ busy: true }) }),
      pill("", { polish: polish({ busy: true, disabled: true }) }),
    ]) {
      expect(markup).toContain('aria-busy="true"');
      // The hand that spins is unavailable without the native attribute.
      expect(markup).toMatch(/<button[^>]*\saria-disabled="true"/);
      expect(markup).not.toMatch(/<button[^>]*\sdisabled=""/);
      // The static ✦ gives way to Button's spinner.
      expect(markup).not.toContain('<span aria-hidden="true">✦</span>');
      expect(markup).toContain("animate-spin");
    }
  });
});

describe("preserves the polish action on other inputs", () => {
  it("disables RewriteButton on empty fields without draft wording or state markers", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <RewriteButton control={polish({ disabled: true })} testId="summary-polish" />
      </I18nextProvider>,
    );
    expect(markup).toMatch(/<button[^>]*\sdisabled=""/);
    expect(markup).toContain("整える");
    expect(markup).not.toContain("data-mode");
    expect(markup).not.toContain("下書き");
  });

  it("keeps the switch outside rewrite-parts.tsx", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "rewrite-parts.tsx"),
      "utf8",
    );
    for (const token of ["redraft", "makeDraft", "data-mode", "match-note-box"]) {
      expect(source, token).not.toContain(token);
    }
  });
});

describe("MatchNoteBox", () => {
  // Goes with the decision it holds, in the pull request that supersedes D-144.
  it("shows only a label and one button without any extra note below the field (D-144)", () => {
    const Stub = createRoutesStub([
      {
        path: "/decisions",
        Component: () => (
          <MatchNoteBox
            jobId="00000000-0000-4000-8000-00000000b001"
            companyName="Acme Ltd."
            note=""
            setNote={() => undefined}
            action="/decisions"
            testId="box"
          />
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/decisions"]} />
      </I18nextProvider>,
    );
    expect(
      markup.replace(/<[^>]*>/g, ""),
      "the note under the box to a company is retired (D-144)",
    ).toBe("会社への一言✦下書きを作る");
  });
});

describe("retiring the redraft action (D-121)", () => {
  it("keeps exactly four match-note-box.tsx exports without RedraftButton or a renamed second button", () => {
    // Pinned by identity, not by spelling: a second pill under any name would
    // widen this set, where a grep for the retired name would pass over it.
    expect(Object.keys(box).sort()).toEqual([
      "DraftOrPolishButton",
      "MatchNoteBox",
      "useMatchRedraft",
      "useRedraft",
    ]);
  });
});
