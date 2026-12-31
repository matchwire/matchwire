import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LiveCountPill } from "./live-count-pill";

describe("LiveCountPill", () => {
  it("renders the count in neutral color inside a polite live region", () => {
    const markup = renderToStaticMarkup(<LiveCountPill count={128}>matches</LiveCountPill>);
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain(">128<");
    expect(markup).toContain("matches");
    expect(markup).toContain("fixed");
  });

  it("visible=false keeps the live region mounted but empty", () => {
    const markup = renderToStaticMarkup(
      <LiveCountPill count={128} visible={false}>
        matches
      </LiveCountPill>,
    );
    expect(markup).toContain('aria-live="polite"');
    expect(markup).not.toContain("128");
  });
});
