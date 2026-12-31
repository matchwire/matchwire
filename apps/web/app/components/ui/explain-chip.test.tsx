// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProvenanceBadge } from "../profile-entry-section";
import { jaTestInstance } from "../../i18n/test-instance";
import jaCandidates from "../../locales/ja/candidates.json" with { type: "json" };
import jaProfile from "../../locales/ja/profile.json" with { type: "json" };
import type { ClaimTrustBadge } from "../../verification.server";
import { VerificationBadge } from "./verification-badge";

/**
 * The two chips that carry an explanation — the provenance chip of a profile
 * entry and the verified badge with its method and date — through the real
 * Radix wiring (D-327): a press opens the explanation, hover and focus alone
 * open nothing, Escape closes it with focus on the chip, and a press outside
 * closes it. A chip with nothing to explain is a plain span.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper positions through floating-ui, which observes the anchor with
// ResizeObserver — absent from jsdom, stubbed as inert.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const withJa = (node: ReactElement) => (
  <I18nextProvider i18n={jaTestInstance()}>{node}</I18nextProvider>
);

const VERIFIED: ClaimTrustBadge = {
  label: "verified",
  method: "issuer_authoritative",
  verifiedAt: "2026-07-01T09:00:00.000Z",
};

const CHIPS = [
  {
    name: "Source tag",
    node: <ProvenanceBadge provenance="inferred" />,
    testId: "provenance-badge",
    words: "inferred",
    explanation: jaProfile.editor.provenanceTitle,
  },
  {
    name: "Verification badge",
    node: <VerificationBadge badge={VERIFIED} testId="trust" />,
    testId: "trust",
    words: jaCandidates.trust.verified,
    explanation: `${jaCandidates.verificationMethod.issuer_authoritative} / 2026-07-01`,
  },
] as const;

let container: HTMLElement | undefined;
let root: Root | undefined;

function mount(node: ReactElement): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(withJa(node));
  });
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  container = undefined;
  root = undefined;
});

function chip(testId: string): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
  if (found === null) throw new Error(`chip ${testId} not mounted`);
  return found;
}

const face = (testId: string) =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}-explanation']`);

describe.each(CHIPS)(
  "$name opens its explanation on activation",
  ({ node, testId, words, explanation }) => {
    it("uses badge text as the button name and provides a touch target", () => {
      mount(node);
      const button = chip(testId);
      expect(button.tagName).toBe("BUTTON");
      expect(button.getAttribute("type")).toBe("button");
      expect(button.textContent).toBe(words);
      expect(button.hasAttribute("aria-label")).toBe(false);
      expect(button.hasAttribute("title")).toBe(false);
      expect([...button.classList]).toEqual(
        expect.arrayContaining(["coarse-hit-target", "inline-flex", "focus-visible:outline-wire"]),
      );
      expect(face(testId)).toBeNull();
      expect(document.body.textContent).not.toContain(explanation);
    });

    it("stays closed on hover or focus alone", () => {
      mount(node);
      const button = chip(testId);
      act(() => {
        button.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
        button.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        button.focus();
      });
      expect(document.activeElement).toBe(button);
      expect(face(testId)).toBeNull();
      expect(document.querySelector("[role='tooltip']")).toBeNull();
    });

    it("opens the explanation with focus on the badge and restores it on Escape", () => {
      mount(node);
      const button = chip(testId);
      act(() => {
        button.focus();
        button.click();
      });
      const opened = face(testId);
      expect(opened?.textContent).toBe(explanation);
      // The opened face is named by the chip's words.
      expect(opened?.getAttribute("aria-label")).toBe(words);
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(button);
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(face(testId)).toBeNull();
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(button);
    });

    it("closes on outside click", async () => {
      mount(node);
      const button = chip(testId);
      act(() => {
        button.click();
      });
      expect(face(testId)).not.toBeNull();
      // Radix starts listening for an outside press one task after the face mounts.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      // jsdom's press carries no pointer type, so Radix waits for the click that follows.
      await act(async () => {
        document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(face(testId)).toBeNull();
    });
  },
);

describe("keeps badges without explanations noninteractive", () => {
  const render = (node: ReactElement) => renderToStaticMarkup(withJa(node));

  it("renders verified, review-needed and self-reported badges without methods or dates as spans outside the tab order", () => {
    const badges: ClaimTrustBadge[] = [
      { label: "verified" },
      { label: "verified", method: "issuer_authoritative" },
      { label: "verified", verifiedAt: "2026-07-01T09:00:00.000Z" },
      { label: "disputed" },
      { label: "self_reported" },
    ];
    for (const badge of badges) {
      const markup = render(<VerificationBadge badge={badge} testId="plain" />);
      expect(markup).toMatch(/^<span [^>]*data-testid="plain"/u);
      expect(markup).not.toContain("<button");
      expect(markup).not.toContain("tabindex");
      expect(markup).not.toContain("aria-expanded");
    }
  });

  it("omits badges for provided or absent provenance", () => {
    expect(render(<ProvenanceBadge provenance="provided" />)).toBe("");
    expect(render(<ProvenanceBadge />)).toBe("");
  });
});
