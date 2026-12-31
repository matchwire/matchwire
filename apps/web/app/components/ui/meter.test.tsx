import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Meter } from "./meter";

/**
 * Meter clamps values to 0..100, and the number crosses via
 * the `--meter-value` custom-property bridge, and role="meter" +
 * aria-valuenow expose it to AT.
 */
describe("Meter", () => {
  it("renders role=meter with the value bridge", () => {
    const markup = renderToStaticMarkup(<Meter value={35} label="Completeness" />);
    expect(markup).toContain('role="meter"');
    expect(markup).toContain('aria-valuemin="0"');
    expect(markup).toContain('aria-valuemax="100"');
    expect(markup).toContain('aria-valuenow="35"');
    expect(markup).toContain('aria-label="Completeness"');
    expect(markup).toContain("--meter-value:35%");
    expect(markup).toContain("w-(--meter-value)");
  });

  it("clamps values above 100", () => {
    const markup = renderToStaticMarkup(<Meter value={120} />);
    expect(markup).toContain('aria-valuenow="100"');
    expect(markup).toContain("--meter-value:100%");
  });

  it("clamps values below 0", () => {
    const markup = renderToStaticMarkup(<Meter value={-5} />);
    expect(markup).toContain('aria-valuenow="0"');
    expect(markup).toContain("--meter-value:0%");
  });
});
