import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { MdEditor } from "./md-editor";

/**
 * Covers write/preview tab semantics, section suggestions, and syntax guidance.
 * The integration suite owns persistence behavior.
 */

function render(sections?: readonly string[], actions?: React.ReactNode): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <MdEditor
        name="intro"
        defaultValue="Body"
        ariaLabel="Company introduction"
        sections={sections}
        actions={actions}
      />
    </I18nextProvider>,
  );
}

/**
 * The markup a reader that passes no `actions` received before the prop
 * existed. The job-posting editor is such a reader, so this string is what
 * keeps its DOM from moving.
 */
const MARKUP_WITHOUT_ACTIONS =
  '<div class="flex flex-col gap-2"><div role="tablist" aria-label="書くとプレビューの切替" class="flex gap-1 border-border border-b"><button type="button" role="tab" aria-selected="true" class="coarse-hit-target cursor-pointer rounded-t-input border-0 bg-transparent px-3 py-1.5 text-body focus-visible:ring-2 focus-visible:ring-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-wire -mb-px border-fg border-b-2 font-semibold text-fg">書く</button><button type="button" role="tab" aria-selected="false" class="coarse-hit-target cursor-pointer rounded-t-input border-0 bg-transparent px-3 py-1.5 text-body focus-visible:ring-2 focus-visible:ring-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-wire text-fg-muted hover:bg-ink-tint">プレビュー</button></div><textarea class="coarse-hit-target block w-full rounded-input border bg-surface px-2.5 py-control-y text-fg placeholder:text-fg-faint disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-wire min-h-24 border-border max-w-none font-mono text-sub" name="intro" rows="10" aria-label="Company introduction" data-testid="md-editor-textarea">Body</textarea><p class="m-0 text-fg-faint text-sub">見出しは「### 」、箇条書きは「- 」、強調は「**」が使えます。</p></div>';

describe("MdEditor writing, preview and suggestions", () => {
  it("starts with Write selected in the two-tab Write and Preview tablist", () => {
    const markup = render();
    expect(markup).toContain('role="tablist"');
    expect(markup.match(/role="tab"/g)).toHaveLength(2);
    expect(markup).toContain("書く");
    expect(markup).toContain("プレビュー");
    // Writing is the initial mode, with the textarea visible.
    expect(markup).toContain('aria-selected="true"');
    expect(markup).toContain('data-testid="md-editor-textarea"');
    expect(markup).toContain("Body");
  });

  it("shows one suggestion button per section including three for companies", () => {
    const markup = render(["About us", "Our values", "Work environment"]);
    expect(markup.match(/data-testid="md-section-suggestion"/g)).toHaveLength(3);
    expect(markup).toContain("＋ About us");
    expect(markup).toContain("＋ Our values");
    expect(markup).toContain("＋ Work environment");
  });

  it("applies coarse-hit-target directly to both tabs and section suggestion buttons", () => {
    const markup = render(["About us"]);
    const tabs = markup.match(/<button[^>]*role="tab"[^>]*>/g) ?? [];
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) expect(tab).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    const suggestion = markup.match(/<button[^>]*data-testid="md-section-suggestion"[^>]*>/)?.[0];
    expect(suggestion).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
  });

  it("omits suggestions without sections and always shows one syntax hint line", () => {
    const markup = render();
    expect(markup).not.toContain("md-section-suggestion");
    expect(markup).toContain("見出しは「### 」、箇条書きは「- 」、強調は「**」が使えます。");
  });
});

describe("MdEditor trailing tab row actions", () => {
  it("preserves markup byte for byte when actions are omitted", () => {
    expect(render()).toBe(MARKUP_WITHOUT_ACTIONS);
  });

  it("keeps markup identical for null and false actions", () => {
    expect(render(undefined, null)).toBe(MARKUP_WITHOUT_ACTIONS);
    expect(render(undefined, false)).toBe(MARKUP_WITHOUT_ACTIONS);
  });

  it("places actions outside the two-tab tablist before the body field", () => {
    const markup = render(
      undefined,
      <button type="button" data-testid="row-action">
        Edit
      </button>,
    );
    const tablistStart = markup.indexOf('role="tablist"');
    // The tablist holds buttons only, so its first closing div is its own.
    const tablistEnd = markup.indexOf("</div>", tablistStart);
    const action = markup.indexOf('data-testid="row-action"');
    const textarea = markup.indexOf('data-testid="md-editor-textarea"');
    expect(tablistStart).toBeGreaterThan(-1);
    expect(action).toBeGreaterThan(tablistEnd);
    expect(action).toBeLessThan(textarea);
    const tablist = markup.slice(tablistStart, tablistEnd);
    expect(tablist.match(/role="tab"/g)).toHaveLength(2);
    expect(tablist).not.toContain("row-action");
    expect(markup.match(/role="tab"/g)).toHaveLength(2);
  });

  it("moves the bottom border from the tablist to the row when actions are present", () => {
    const markup = render(undefined, <button type="button">Edit</button>);
    // Reverse wrapping moves actions above the tabs when space runs out.
    // Tabs stay on the rule (D-326). Actions align right within their row.
    expect(markup).toContain(
      '<div class="flex flex-wrap-reverse items-stretch justify-between gap-2 border-border border-b"><div role="tablist"',
    );
    expect(markup).toMatch(/<div role="tablist" aria-label="[^"]*" class="flex gap-1">/);
    expect(markup).toContain('</div><div class="ml-auto flex shrink-0 items-center"><button');
  });
});
