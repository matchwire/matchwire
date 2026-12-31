// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CandidateAvatar } from "./candidate-avatar";

/**
 * The employer chip's load-error fallback (ADR-0158): a broken presign (an
 * expired URL in a long-lived tab) must land back on the initials chip,
 * never a broken image. Static markup cannot fire `onError`, so this runs
 * in jsdom (the shell chip's harness).
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("CandidateAvatar fallback", () => {
  it("an image load error falls back to the initials chip", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <CandidateAvatar
          url="https://signed.example/avatars/p/display-2b3c4d5e.jpg"
          name="Taro Candidate"
        />,
      );
    });
    const image = container.querySelector('[data-testid="candidate-avatar-image"]');
    expect(image).not.toBeNull();
    act(() => {
      image?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector('[data-testid="candidate-avatar-image"]')).toBeNull();
    expect(container.textContent).toContain("T");
  });
});
