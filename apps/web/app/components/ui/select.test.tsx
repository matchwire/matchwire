import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FOCUS_RING } from "./cn";
import { Select } from "./select";

/**
 * The element stays a native <select> (platform pickers, `selectOption()`),
 * retokenized with the shared control height and a custom chevron.
 */
describe("Select", () => {
  for (const variant of ["default", "compact"] as const) {
    it(`${variant}: native select with the control skin and chevron`, () => {
      const markup = renderToStaticMarkup(
        <Select variant={variant} name="stage" defaultValue="b">
          <option value="a">A</option>
          <option value="b">B</option>
        </Select>,
      );
      expect(markup).toContain("<select");
      expect(markup).toContain("appearance-none");
      // D-211: the select itself wears the coarse hit box, ahead of the skin;
      // the control height is its floor and its text may fold.
      expect(markup).toContain(
        '<select class="coarse-hit-target peer block h-auto min-h-control whitespace-normal ',
      );
      expect(markup).toContain("<svg");
      expect(markup).toContain('aria-hidden="true"');
      for (const focusClass of FOCUS_RING.split(" ")) {
        expect(markup).toContain(focusClass);
      }
      expect(markup).toContain('<option value="a">A</option>');
    });
  }

  it("oneLine: the exact control height and no folding", () => {
    const markup = renderToStaticMarkup(
      <Select oneLine>
        <option>A</option>
      </Select>,
    );
    expect(markup).toContain('<select class="coarse-hit-target peer block h-control ');
    expect(markup).not.toContain("whitespace-normal");
  });

  it("invalid renders aria-invalid and the error border", () => {
    const markup = renderToStaticMarkup(
      <Select invalid>
        <option>A</option>
      </Select>,
    );
    expect(markup).toContain('aria-invalid="true"');
    expect(markup).toContain("border-error-text");
  });
});
