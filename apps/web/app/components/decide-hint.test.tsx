import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId } from "../testing/tag-classes";
import {
  DECIDE_HINT_STORAGE_KEY,
  DecideHint,
  isHintDismissed,
  persistHintDismissed,
  useDismissedHint,
} from "./decide-hint";

/**
 * Tests storage-injected pure functions separately from presentation.
 * `renderToStaticMarkup` does not run effects, exposing the SSR initial state.
 */

function fakeStorage(): Storage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  };
}

describe("persisting dismissal", () => {
  it("uses a single global key named mw-decide-hint", () => {
    expect(DECIDE_HINT_STORAGE_KEY).toBe("mw-decide-hint");
  });

  it("starts undismissed and persists dismissal as off", () => {
    const storage = fakeStorage();
    expect(isHintDismissed(storage, DECIDE_HINT_STORAGE_KEY)).toBe(false);
    persistHintDismissed(storage, DECIDE_HINT_STORAGE_KEY);
    expect(storage.store.get(DECIDE_HINT_STORAGE_KEY)).toBe("off");
    expect(isHintDismissed(storage, DECIDE_HINT_STORAGE_KEY)).toBe(true);
  });

  it("ignores writes to unrelated keys", () => {
    const storage = fakeStorage();
    persistHintDismissed(storage, "mw-other-hint");
    expect(isHintDismissed(storage, DECIDE_HINT_STORAGE_KEY)).toBe(false);
  });
});

function render(node: ReactElement): string {
  return renderToStaticMarkup(<I18nextProvider i18n={jaTestInstance()}>{node}</I18nextProvider>);
}

describe("DecideHint visibility", () => {
  it("shows the hint and dismissal button when dismissed=false", () => {
    const markup = render(
      <DecideHint
        text="Select a slot to confirm the interview."
        dismissed={false}
        onDismiss={() => {}}
      />,
    );
    expect(markup).toContain('data-testid="decide-hint"');
    expect(markup).toContain("Select a slot to confirm the interview.");
    expect(markup).toContain('data-testid="decide-hint-dismiss"');
    expect(markup).toContain("次から表示しない");
  });

  it("wraps the button on narrow screens while letting text grow from its basis and limiting the button to row width", () => {
    const markup = render(
      <DecideHint
        text="Select a slot to confirm the interview."
        dismissed={false}
        onDismiss={() => {}}
      />,
    );
    expect(classesByTestId(markup, "decide-hint")).toEqual(
      expect.arrayContaining(["flex", "flex-wrap"]),
    );
    const sentence = /<p class="([^"]*)"/.exec(markup)?.[1]?.split(" ") ?? [];
    expect(sentence).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "basis-24"]));
    expect(classesByTestId(markup, "decide-hint-dismiss")).toEqual(
      expect.arrayContaining(["ml-auto", "max-w-full"]),
    );
    // Wording too long for one line wraps inside the button.
    expect(classesByTestId(markup, "decide-hint-dismiss")).not.toContain("whitespace-nowrap");
  });

  it("renders nothing when initialized with dismissed=true", () => {
    const markup = render(
      <DecideHint text="Select a slot to confirm the interview." dismissed onDismiss={() => {}} />,
    );
    expect(markup).toBe("");
  });
});

describe("useDismissedHint during SSR", () => {
  it("shows the hint during SSR and first render before reading localStorage after mount", () => {
    function Probe() {
      const hint = useDismissedHint(DECIDE_HINT_STORAGE_KEY);
      return <span>{hint.dismissed ? "dismissed" : "visible"}</span>;
    }
    // Rendering without `window` proves the hook is SSR-safe.
    expect(renderToStaticMarkup(<Probe />)).toContain("visible");
  });
});
