import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CandidateAvatar } from "./candidate-avatar";

/**
 * The employer identity chip's static contract (ADR-0158): a presigned
 * display-raster URL renders as a DECORATIVE image (empty alt, aria-hidden
 * wrapper — the adjacent name text is the accessible identity), null falls
 * back to the name's first character, and a nameless view shows the empty
 * circle. The load-error fallback lives in
 * `candidate-avatar.interaction.test.tsx` (static markup cannot fire
 * `onError`).
 */

describe("CandidateAvatar", () => {
  it("with a display URL: decorative image, no initial", () => {
    const markup = renderToStaticMarkup(
      <CandidateAvatar
        url="https://signed.example/avatars/p/display-2b3c4d5e.jpg"
        name="Taro Candidate"
      />,
    );
    expect(markup).toContain('data-testid="candidate-avatar"');
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('data-testid="candidate-avatar-image"');
    expect(markup).toContain('alt=""');
    expect(markup).not.toContain('data-testid="candidate-avatar-initial"');
  });

  it("without a URL: the name's first character, no image", () => {
    const markup = renderToStaticMarkup(<CandidateAvatar url={null} name="Taro Candidate" />);
    expect(markup).toContain('data-testid="candidate-avatar-initial"');
    expect(markup).toContain(">T</span>");
    expect(markup).not.toContain('data-testid="candidate-avatar-image"');
  });

  it("a nameless view shows the empty circle (no character, no image)", () => {
    const markup = renderToStaticMarkup(<CandidateAvatar url={null} name="" />);
    expect(markup).toContain('data-testid="candidate-avatar-initial"');
    expect(markup).not.toContain('data-testid="candidate-avatar-image"');
    expect(markup).toContain("></span>");
  });
});
