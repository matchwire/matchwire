import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ComboboxInput } from "./combobox-input";

/**
 * The combobox input inherits `CONTROL_CLASSES` from `Input`: the same skin,
 * the coarse hit box (D-211) and no `h-control` — its box is the natural one
 * under the app's line-height, which the resilience lane measures.
 */
describe("ComboboxInput", () => {
  it("owns the combobox role and wears coarse-hit-target without h-control", () => {
    const markup = renderToStaticMarkup(
      <ComboboxInput expanded={false} controls="listbox-1" name="q" />,
    );
    expect(markup).toContain('role="combobox"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('aria-controls="listbox-1"');
    expect(markup).toContain('class="coarse-hit-target block w-full');
    expect(markup).not.toContain("h-control");
    expect(markup).toContain("border-border");
  });

  it("invalid renders aria-invalid and the error border", () => {
    const markup = renderToStaticMarkup(<ComboboxInput expanded controls="listbox-1" invalid />);
    expect(markup).toContain('aria-invalid="true"');
    expect(markup).toContain("border-error-text");
  });
});
