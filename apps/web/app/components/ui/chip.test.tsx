import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Chip, ChipRemoveButton } from "./chip";
import { FOCUS_RING } from "./cn";
import { renderEn, renderJa } from "./i18n.test-helper";

/** Chip saturation tiers: Tier 1 uses a light wire face; Tier 2 is neutral. */
describe("Chip", () => {
  it("tier=1 renders the wire-tint face with wire-text", () => {
    const markup = renderToStaticMarkup(<Chip tier={1}>Interest: high</Chip>);
    expect(markup).toContain("bg-wire-tint");
    expect(markup).toContain("text-wire-text");
    expect(markup).toContain("rounded-full");
    expect(markup).toContain("Interest: high");
  });

  it("tier=2 renders the neutral ink-tint face with fg", () => {
    const markup = renderToStaticMarkup(<Chip tier={2}>TypeScript</Chip>);
    expect(markup).toContain("bg-ink-tint");
    expect(markup).toContain("text-fg");
    expect(markup).not.toContain("bg-wire-tint");
  });

  it("tier=confirmed is the quiet shape in the success colour with no fill (D-118)", () => {
    const markup = renderToStaticMarkup(<Chip tier="confirmed">Applied</Chip>);
    expect(markup).toContain("border-success-text");
    expect(markup).toContain("text-success-text");
    expect(markup).toContain("bg-transparent");
    expect(markup).not.toContain("bg-success-tint");
    expect(markup).not.toContain("border-border-soft");
  });
});

/**
 * The chip's × is one part that wears the coarse hit box itself (D-209) and
 * reads “× Remove” so the glyph never carries the meaning alone (D-234, §12).
 */
describe("Chip onRemove", () => {
  it("renders the × as the last child with the chip's label, testid and the coarse hit box, and pulls the right padding in (AC1a)", () => {
    const markup = renderJa(
      <Chip
        tier={2}
        onRemove={() => undefined}
        removeLabel="TypeScriptを外す"
        removeTestId="t-remove"
        addField={{ current: null }}
      >
        TypeScript
      </Chip>,
    );
    expect(markup).toMatch(/^<span class="[^"]* pr-1">TypeScript<button /);
    expect(markup).toContain(
      '<button type="button" class="coarse-hit-target inline-flex h-4 shrink-0 cursor-pointer items-center justify-center gap-0.5 whitespace-nowrap rounded-full border-0 bg-transparent px-1 py-0 text-fg text-sub hover:bg-border-soft',
    );
    expect(markup).toContain('aria-label="TypeScriptを外す"');
    expect(markup).toContain('data-testid="t-remove"');
    expect(markup).toContain("<svg");
    // The word follows the glyph and is the button's last child (D-234).
    expect(markup).toMatch(/<\/svg>外す<\/button><\/span>$/);
    expect(markup).not.toContain("size-4");
  });

  it("the ×'s visible word is contained in its accessible name in ja and en (WCAG 2.5.3, D-234 / AC2)", () => {
    const ja = renderJa(
      <Chip
        tier={2}
        onRemove={() => undefined}
        removeLabel="TypeScriptを外す"
        addField={{ current: null }}
      >
        TypeScript
      </Chip>,
    );
    expect(ja).toMatch(/<\/svg>外す<\/button>/);
    expect(ja.match(/aria-label="([^"]+)"/)?.[1]).toContain("外す");
    const en = renderEn(
      <Chip
        tier={2}
        onRemove={() => undefined}
        removeLabel="Remove TypeScript"
        addField={{ current: null }}
      >
        TypeScript
      </Chip>,
    );
    expect(en).toMatch(/<\/svg>Remove<\/button>/);
    expect(en.match(/aria-label="([^"]+)"/)?.[1]).toContain("Remove");
  });

  it("without onRemove the class string is byte-for-byte today's and no button renders (AC1b)", () => {
    const markup = renderToStaticMarkup(<Chip tier={2}>TypeScript</Chip>);
    expect(markup).toBe(
      '<span class="inline-flex items-center gap-chip rounded-full px-2.5 py-px text-meta whitespace-nowrap bg-ink-tint text-fg">TypeScript</span>',
    );
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("pr-1");
  });

  it("ChipRemoveButton alone wears the coarse hit box, the 16px-high fine box and the focus ring, and merges the consumer's colour (AC1c)", () => {
    const plain = renderEn(<ChipRemoveButton aria-label="Remove" />);
    expect(plain).toContain('type="button"');
    expect(plain).toContain("coarse-hit-target");
    expect(plain).toContain(" h-4 ");
    expect(plain).not.toContain("size-4");
    for (const token of FOCUS_RING.split(" ")) expect(plain).toContain(token);
    expect(plain).toContain("text-fg");
    expect(plain).toContain("hover:bg-border-soft");
    expect(plain).toContain("<svg");
    const tinted = renderEn(
      <ChipRemoveButton aria-label="Remove" className="text-wire-text hover:bg-wire-tint-strong" />,
    );
    expect(tinted).toContain("text-wire-text");
    expect(tinted).toContain("hover:bg-wire-tint-strong");
    expect(tinted).not.toContain("text-fg ");
    expect(tinted).not.toContain("hover:bg-border-soft");
    expect(tinted).toContain("coarse-hit-target");
  });
});

/**
 * A chip's × hands its focus to the chip beside it (`chip-remove-focus.ts`),
 * and the type makes every consumer name the list's add field. The seat the
 * focus lands on is the consumer's row, which no type asks for: a consumer
 * that names the field and forgets the seat would place nothing, silently.
 * Every source file that hands a chip its `addField`, or calls the watch
 * from a remove hand of its own (a row that is no chip), wears the seat too.
 * The walk is the whole app: a route draws such rows itself (the company
 * page's facts).
 */
describe("a removable chip's consumers", () => {
  const app = join(import.meta.dirname, "..", "..");
  const sources = readdirSync(app, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx") && !file.includes(".test."))
    .map((file) => ({ file, text: readFileSync(join(app, file), "utf8") }));
  const consumers = sources.filter(
    ({ file, text }) =>
      /\baddField\s*[=:,}]/.test(text) ||
      // The name, not the call: an import under another name still names it.
      (file !== "components/ui/chip.tsx" && /\bwatchChipRemovePressed\b/.test(text)),
  );

  it("are the eight that pass a remove hand, and each marks its rows as seats", () => {
    expect(consumers.map(({ file }) => file).sort()).toEqual([
      "components/aspect-list-editor.tsx",
      "components/job-posting-editor.tsx",
      "components/profile-skills-section.tsx",
      "components/search/search-skills-picker.tsx",
      "components/ui/chip.tsx",
      "components/ui/location-picker.tsx",
      "components/ui/occupation-combobox.tsx",
      "routes/company.tsx",
    ]);
    for (const { file, text } of consumers) {
      if (file === "components/ui/chip.tsx") continue;
      expect(text, file).toContain("{...CHIP_SEAT_PROPS}");
      expect(text, file).toContain("CHIP_SEAT_CLASS");
    }
  });
});
