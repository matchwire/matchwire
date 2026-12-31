import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PersonChip, PersonChipAvatar } from "./person-chip";

describe("PersonChip", () => {
  it("with a display URL: decorative image + the full bare name, no initial", () => {
    const markup = renderToStaticMarkup(
      <PersonChip
        avatarUrl="https://signed.example/avatars/p/display-2b3c4d5e.jpg"
        name="Minato Mashiba"
      />,
    );
    expect(markup).toContain('data-testid="person-chip"');
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('data-testid="person-chip-image"');
    expect(markup).toContain('alt=""');
    expect(markup).not.toContain('data-testid="person-chip-initial"');
    // The FULL name, bare: no truncation, no honorific suffix.
    expect(markup).toContain(">Minato Mashiba</span>");
    expect(markup).not.toContain("さん");
  });

  it("without a URL: the name's first character, no image", () => {
    const markup = renderToStaticMarkup(<PersonChip avatarUrl={null} name="Ao Hoshino" />);
    expect(markup).toContain('data-testid="person-chip-initial"');
    expect(markup).toContain(">A</span>");
    expect(markup).not.toContain('data-testid="person-chip-image"');
    expect(markup).toContain(">Ao Hoshino</span>");
  });

  it("the initial is surrogate-safe: an astral first character survives whole", () => {
    // charAt(0) would split the surrogate pair.
    const markup = renderToStaticMarkup(<PersonChip avatarUrl={null} name="𩸽田 太郎" />);
    expect(markup).toContain(">𩸽</span>");
  });

  it("the name folds inside the chip: the chip holds no one-line rule, the name element wears wrap-anywhere and its own test id (D-310)", () => {
    const markup = renderToStaticMarkup(<PersonChip avatarUrl={null} name="Minato Mashiba" />);
    expect(markup).toMatch(
      /^<span data-testid="person-chip" class="inline-flex items-center gap-1\.5">/,
    );
    expect(markup).not.toContain("whitespace-nowrap");
    expect(markup).not.toContain("truncate");
    expect(markup).toContain(
      '<span class="wrap-anywhere font-semibold" data-testid="person-chip-name">Minato Mashiba</span>',
    );
    // The avatar never shrinks beside a folded name.
    expect(markup).toMatch(/<span aria-hidden="true" class="[^"]*\bflex-none\b[^"]*">/);
  });

  it("a consumer can hold the chip to one line — the table row head's exit (D-310)", () => {
    const markup = renderToStaticMarkup(
      <PersonChip avatarUrl={null} name="Minato Mashiba" className="whitespace-nowrap" />,
    );
    expect(markup).toMatch(
      /^<span data-testid="person-chip" class="inline-flex items-center gap-1\.5 whitespace-nowrap">/,
    );
  });

  it("a nameless view shows the empty circle (no character, no image)", () => {
    const markup = renderToStaticMarkup(<PersonChip avatarUrl={null} name="" />);
    expect(markup).toContain('data-testid="person-chip-initial"');
    expect(markup).not.toContain('data-testid="person-chip-image"');
  });
});

describe("PersonChipAvatar", () => {
  it("carries the chip's avatar contract alone — testids included — for rows with their own name block", () => {
    const markup = renderToStaticMarkup(
      <PersonChipAvatar avatarUrl={null} name="Minato Mashiba" />,
    );
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('data-testid="person-chip-initial"');
    expect(markup).not.toContain('data-testid="person-chip"');
    // The avatar part never renders the name text itself.
    expect(markup).not.toContain("Minato Mashiba");
  });
});
