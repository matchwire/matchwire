import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MemoryRouter } from "react-router";
import {
  AMBER_BUTTON_CLASSES,
  Button,
  ButtonLink,
  type ButtonProps,
  buttonVariants,
} from "./button";
import { FOCUS_RING } from "./cn";

/**
 * Button output contains amber classes only for
 * `intent="human-decision"` (§9-②), every variant renders the disabled state
 * and the §12 focus ring, and `danger` carries the §4 error pair. The amber
 * class names are imported from button.tsx (the allowlisted file) so this
 * test never writes an amber token itself.
 */

const VARIANTS = ["solid", "outline", "ghost", "danger"] as const;

function render(props: ButtonProps = {}): string {
  return renderToStaticMarkup(<Button {...props}>Run</Button>);
}

describe("Button", () => {
  it("renders amber classes only for intent=human-decision, on every variant", () => {
    // Guard the guard: an emptied constant would make the loops below assert
    // nothing while human-decision silently lost its §9 face.
    expect(AMBER_BUTTON_CLASSES.length).toBeGreaterThan(0);
    for (const variant of VARIANTS) {
      const plain = render({ variant });
      const decision = render({ variant, intent: "human-decision" });
      for (const amberClass of AMBER_BUTTON_CLASSES) {
        expect(plain).not.toContain(amberClass);
        expect(decision).toContain(amberClass);
      }
      // Text placed on an amber face must use the foreground token.
      expect(decision).toContain("text-fg");
    }
  });

  it("renders the focus ring and the disabled state on every variant", () => {
    for (const variant of VARIANTS) {
      const markup = render({ variant, disabled: true });
      expect(markup).toContain("disabled");
      expect(markup).toContain("disabled:opacity-50");
      for (const ringClass of FOCUS_RING.split(" ")) {
        expect(markup).toContain(ringClass);
      }
    }
  });

  it("uses a bg separator plus an outer wire outline on every surface", () => {
    expect(FOCUS_RING).toContain("focus-visible:ring-bg");
    expect(FOCUS_RING).toContain("focus-visible:outline-wire");
    expect(FOCUS_RING).toContain("focus-visible:outline-offset-2");
  });

  it("opts every Button and ButtonLink face into the coarse-pointer height floor, and into no width floor (D-296)", () => {
    const link = renderToStaticMarkup(
      <MemoryRouter>
        <ButtonLink to="/x">Open</ButtonLink>
      </MemoryRouter>,
    );
    for (const markup of [render(), link]) {
      const classes = markup.match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
      expect(classes).toContain("coarse-hit-height");
      // The two-axis class would floor the width at 44 and let a row squeeze
      // the button under its longest word.
      expect(classes).not.toContain("coarse-hit-target");
    }
    expect(buttonVariants().split(" ")).toContain("coarse-hit-height");
    expect(buttonVariants().split(" ")).not.toContain("coarse-hit-target");
  });

  it("danger renders the §4 error fill (measured error-text on error-tint)", () => {
    const markup = render({ variant: "danger" });
    expect(markup).toContain("bg-error-tint");
    expect(markup).toContain("text-error-text");
    expect(markup).toContain("border-error-text");
  });

  it("defaults to the outline variant and md size", () => {
    const markup = render();
    expect(markup).toContain("border-border");
    expect(markup).toContain("bg-surface");
    expect(markup).toContain("text-meta");
  });

  it("supports the sm size (§10 meta step)", () => {
    expect(render({ size: "sm" })).toContain("text-meta");
  });

  it("size=control takes the body-size field's height as its floor (§8)", () => {
    const markup = render({ size: "control" });
    expect(markup).toContain("min-h-control-body");
    expect(markup).toContain("text-meta");
  });

  it("defaults type=button and lets callers submit explicitly", () => {
    expect(render()).toContain('type="button"');
    expect(render({ type: "submit" })).toContain('type="submit"');
  });

  it("busy renders aria-busy plus the reduced-motion-aware spinner; absent otherwise", () => {
    const busy = render({ busy: true });
    expect(busy).toContain('aria-busy="true"');
    expect(busy).toContain("animate-spin");
    expect(busy).toContain("motion-reduce:animate-none");
    expect(busy).toContain('aria-hidden="true"');

    const idle = render();
    expect(idle).not.toContain("aria-busy");
    expect(idle).not.toContain("animate-spin");
  });

  it("busy is independent of disabled (resubmission stays the caller's fetcher design)", () => {
    const markup = render({ busy: true });
    expect(markup).not.toContain('disabled=""');
  });
});
