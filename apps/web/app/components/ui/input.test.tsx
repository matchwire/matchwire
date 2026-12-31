import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FOCUS_RING } from "./cn";
import { Input, Textarea } from "./input";

/** Token skin + invalid → aria-invalid + error border (§4/§12). */
describe("Input", () => {
  it("renders the token control skin with the focus ring", () => {
    const markup = renderToStaticMarkup(<Input name="title" />);
    expect(markup).toContain("rounded-input");
    expect(markup).toContain("border-border");
    for (const ringClass of FOCUS_RING.split(" ")) {
      expect(markup).toContain(ringClass);
    }
    expect(markup).not.toContain("aria-invalid");
  });

  it("invalid renders aria-invalid and the error border", () => {
    const markup = renderToStaticMarkup(<Input invalid />);
    expect(markup).toContain('aria-invalid="true"');
    expect(markup).toContain("border-error-text");
    expect(markup).not.toContain("border-border ");
  });

  // D-211: the field itself wears the coarse hit box, in front of the skin,
  // and keeps the control height that a fine pointer still reads.
  it("field and compact wear coarse-hit-target ahead of the skin and keep h-control", () => {
    for (const variant of ["field", "compact"] as const) {
      const markup = renderToStaticMarkup(<Input variant={variant} name="q" />);
      expect(markup).toContain('class="coarse-hit-target block w-full');
      expect(markup).toContain(" h-control ");
    }
  });
});

describe("Textarea", () => {
  it("renders the same contract as Input", () => {
    const plain = renderToStaticMarkup(<Textarea name="summary" />);
    expect(plain).toContain("rounded-input");
    expect(plain).toContain("border-border");
    const invalid = renderToStaticMarkup(<Textarea invalid />);
    expect(invalid).toContain('aria-invalid="true"');
    expect(invalid).toContain("border-error-text");
  });

  it("wears coarse-hit-target and keeps min-h-24 (D-211)", () => {
    const markup = renderToStaticMarkup(<Textarea name="summary" />);
    expect(markup).toContain('class="coarse-hit-target block w-full');
    expect(markup).toContain(" min-h-24 ");
  });
});
