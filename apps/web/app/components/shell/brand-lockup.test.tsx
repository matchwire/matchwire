import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  LOCKUP_VIEW_BOX,
  SYMBOL_PADS,
  SYMBOL_PATH_D,
  SYMBOL_STROKE_WIDTH,
  SYMBOL_VIEW_BOX,
  WORDMARK_PATHS,
} from "../brand-geometry.generated";
import { BrandLockup, BrandSymbol } from "./brand-lockup";

describe("BrandLockup", () => {
  const markup = renderToStaticMarkup(<BrandLockup />);

  it("uses generated viewBox, symbol, padding and nine wordmark paths", () => {
    expect(markup).toContain(`viewBox="${LOCKUP_VIEW_BOX}"`);
    expect(markup).toContain(`d="${SYMBOL_PATH_D}"`);
    expect(markup).toContain(`stroke-width="${SYMBOL_STROKE_WIDTH}"`);
    for (const pad of SYMBOL_PADS) {
      expect(markup).toContain(
        `<circle cx="${pad.cx}" cy="${pad.cy}" r="${pad.r}" fill="currentColor">`,
      );
    }
    expect(WORDMARK_PATHS).toHaveLength(9);
    for (const d of WORDMARK_PATHS) {
      expect(markup).toContain(`<path fill="currentColor" d="${d}">`);
    }
    // Exactly the symbol track + nine wordmark paths — no stray geometry.
    expect(markup.split("<path").length - 1).toBe(1 + WORDMARK_PATHS.length);
  });

  it("keeps accessibility, text-wire and className composition handwritten", () => {
    expect(markup).toContain('role="img"');
    expect(markup).toContain('aria-label="matchwire"');
    expect(markup).toContain('class="text-wire"');
    expect(markup).toContain("block h-5.5 w-auto");
    // tailwind-merge resolves the height conflict in favor of the caller.
    expect(renderToStaticMarkup(<BrandLockup className="h-7" />)).toContain("block w-auto h-7");
  });
});

describe("BrandSymbol", () => {
  const markup = renderToStaticMarkup(<BrandSymbol />);

  it("uses generated symbol viewBox, path and padding without a wordmark", () => {
    expect(markup).toContain(`viewBox="${SYMBOL_VIEW_BOX}"`);
    expect(markup).toContain(`d="${SYMBOL_PATH_D}"`);
    expect(markup).toContain(`stroke-width="${SYMBOL_STROKE_WIDTH}"`);
    for (const pad of SYMBOL_PADS) {
      expect(markup).toContain(
        `<circle cx="${pad.cx}" cy="${pad.cy}" r="${pad.r}" fill="currentColor">`,
      );
    }
    // Exactly the symbol track — no wordmark path rides along.
    expect(markup.split("<path").length - 1).toBe(1);
    for (const d of WORDMARK_PATHS) {
      expect(markup).not.toContain(d);
    }
  });

  it("preserves accessibility, text-wire, size-6 minimum and className composition", () => {
    expect(markup).toContain('role="img"');
    expect(markup).toContain('aria-label="matchwire"');
    expect(markup).toContain("block size-6 text-wire");
    // tailwind-merge keeps the caller's responsive hide beside the base classes.
    expect(renderToStaticMarkup(<BrandSymbol className="min-[390px]:hidden" />)).toContain(
      "block size-6 text-wire min-[390px]:hidden",
    );
  });
});
