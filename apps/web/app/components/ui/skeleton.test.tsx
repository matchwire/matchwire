import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Skeleton } from "./skeleton";

/**
 * The neutral not-yet-arrived placeholder: ink-tint only, decorative to AT,
 * minimal pulse that reduced-motion stops (§12).
 */
describe("Skeleton", () => {
  it("uses ink-tint, hides from assistive technology and stops pulsing for reduced motion", () => {
    const markup = renderToStaticMarkup(<Skeleton className="h-4 w-1/2" />);
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain("bg-ink-tint");
    expect(markup).toContain("animate-pulse");
    expect(markup).toContain("motion-reduce:animate-none");
    expect(markup).toContain("h-4");
    expect(markup).toContain("w-1/2");
  });
});
