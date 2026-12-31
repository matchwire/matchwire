// @vitest-environment jsdom
import type { LanguageCode } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { setInputValue as setValue } from "../../testing/ime-interaction-test-utils";
import { LanguageCombobox } from "./language-combobox";

// Search runs locally, so the results must be ready in the same turn.
declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let onPick: Mock<(code: LanguageCode, label: string) => void>;

function Host() {
  const [text, setText] = useState("");
  return (
    <LanguageCombobox
      value={text}
      onValueChange={setText}
      onPick={(code, label) => {
        onPick(code, label);
        setText(label);
      }}
      ariaLabel="Language"
      data-testid="lang"
    />
  );
}

async function mount(): Promise<void> {
  onPick = vi.fn<(code: LanguageCode, label: string) => void>();
  const Stub = createRoutesStub([{ path: "/profile", Component: Host }]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function input(): HTMLInputElement {
  const element = byTestId("lang-input");
  if (element === null) throw new Error("language combobox input missing");
  return element as HTMLInputElement;
}

async function focus(element: HTMLInputElement): Promise<void> {
  await act(async () => {
    element.focus();
  });
}

function optionLabels(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-testid^='lang-option-']")].map(
    // The row's first child is its one line (D-278); the label is that line's first piece.
    (option) => option.firstElementChild?.firstElementChild?.textContent ?? "",
  );
}

describe("client search within a closed vocabulary", () => {
  it.each(["繁体字", "マンダリン", "普通話"])(
    "maps Japanese alias %# to Chinese (zh)",
    async (query) => {
      await mount();
      await setValue(input(), query);
      const labels = optionLabels();
      expect(labels[0]).toBe("中国語");

      await act(async () => {
        byTestId("lang-option-0")?.click();
      });
      expect(onPick).toHaveBeenCalledWith("zh", "中国語");
      expect(input().value).toBe("中国語");
    },
  );

  it("ranks zh first for Taiwan and includes Taiwanese Hokkien (nan)", async () => {
    await mount();
    await setValue(input(), "台湾");
    const labels = optionLabels();
    expect(labels[0]).toBe("中国語");
    expect(labels).toContain("台湾語(閩南語)");
  });

  it("pins en, ja, zh and ko display names first on empty input", async () => {
    await mount();
    await focus(input());
    expect(optionLabels()).toEqual(["英語", "日本語", "中国語", "韓国語"]);
  });

  it("shows the empty note without a creation option for unknown terms", async () => {
    await mount();
    await setValue(input(), "クリンゴン語");
    expect(optionLabels()).toEqual([]);
    expect(byTestId("lang-create")).toBeNull();
    expect(byTestId("lang-empty-note")).not.toBeNull();
  });

  it("resolves the same language by display name, English name or code", async () => {
    await mount();
    for (const query of ["日本語", "japanese", "ja"]) {
      await setValue(input(), query);
      expect(optionLabels()[0], query).toBe("日本語");
    }
  });
});
