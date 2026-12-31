import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DecisionFrame, type DecisionFrameProps } from "./decision-frame";

/**
 * The frame is a pure grid kernel, so the contract IS the emitted class/style
 * strings: the migrated decision surfaces rely on them staying byte-stable,
 * and the 941–980px band sits outside the VRT viewport widths — these value
 * pins are the only guard there.
 */

function frame(props: Partial<DecisionFrameProps> = {}) {
  return renderToStaticMarkup(
    <DecisionFrame rail={<p>rail</p>} railLabel="Decision" {...props}>
      <p>body</p>
    </DecisionFrame>,
  );
}

describe("shared geometry at 941px with a 300px minimum rail and gap-5", () => {
  it("provides complete grid classes and inline style bindings", () => {
    const markup = frame();
    expect(markup).toContain("grid-cols-1");
    expect(markup).toContain("items-start");
    expect(markup).toContain("gap-5");
    expect(markup).toContain("min-[941px]:grid-cols-(--decision-cols)");
    expect(markup).toContain("--decision-cols:minmax(0,2fr) minmax(300px,1fr)");
  });

  it("places the rail first in the DOM and last in two columns with min-w-0 on the body", () => {
    const markup = frame();
    expect(markup).toContain("order-first");
    expect(markup).toContain("min-[941px]:order-last");
    expect(markup).toContain('aria-label="Decision"');
    expect(markup).toContain("min-w-0");
    // The aside precedes the body div regardless of visual order.
    expect(markup.indexOf("<aside")).toBeLessThan(markup.indexOf("min-w-0"));
  });
});

describe("sticky content and remainder", () => {
  it("wraps sticky content then remainder in one aside with boxless wrappers in one column", () => {
    const markup = frame({ rail: <p>hands</p>, railRest: <p>rest</p> });
    expect(markup.match(/<aside/g)).toHaveLength(1);
    expect(markup).toContain('aria-label="Decision"');
    const [, held, rest] =
      /<aside[^>]*><div class="([^"]*)" data-rail-held-part=""><p>hands<\/p><\/div><div class="([^"]*)" data-rail-rest-part=""><p>rest<\/p><\/div><\/aside>/.exec(
        markup,
      ) ?? [];
    expect(held?.split(" ")).toEqual(expect.arrayContaining(["contents", "min-[941px]:flex"]));
    expect(rest?.split(" ")).toEqual(expect.arrayContaining(["contents", "min-[941px]:flex"]));
  });

  it("keeps the rail directly inside the aside without a remainder", () => {
    const markup = frame({ rail: <p>hands</p> });
    expect(markup).toMatch(/<aside[^>]*><p>hands<\/p><\/aside>/);
    expect(markup).not.toContain("data-rail-held-part");
  });
});

describe("forwarded props", () => {
  it("passes className and data-testid to the container and corresponding props to each section", () => {
    const markup = renderToStaticMarkup(
      <DecisionFrame
        rail={<p>rail</p>}
        railLabel="Decision"
        className="mt-2"
        data-testid="frame-root"
        railClassName="space-y-3"
        railTestId="decision-zone"
        bodyClassName="space-y-6"
        bodyTestId="posting-body"
      >
        <p>body</p>
      </DecisionFrame>,
    );
    expect(markup).toContain("mt-2");
    expect(markup).toContain('data-testid="frame-root"');
    expect(markup).toContain('data-testid="decision-zone"');
    expect(markup).toContain('data-testid="posting-body"');
    // Caller-supplied faces compose with the positional classes.
    expect(markup).toContain("order-first space-y-3 min-[941px]:order-last");
    expect(markup).toContain("min-w-0 space-y-6");
  });
});
