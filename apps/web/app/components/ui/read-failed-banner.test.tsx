// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUPPORTED_LOCALES } from "../../i18n/config";
import { createI18nInstance } from "../../i18n/instance";
import { jaTestInstance, localeTestInstance } from "../../i18n/test-instance";
import { ReadFailedBanner } from "./read-failed-banner";
import { unpressable } from "../../testing/unpressable";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const READ_FAILED = {
  ja: "読み込めませんでした。通信を確認して、もう一度お試しください。",
  en: "Could not load. Check your connection and try again.",
  "zh-Hans": "无法加载。请检查网络连接后重试。",
  "zh-Hant": "無法載入。請檢查網路連線後重試。",
} as const;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function draw(props: { failure: unknown; retry?: () => void; busy?: boolean }): void {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <input data-testid="elsewhere" />
        <ReadFailedBanner
          failure={props.failure}
          retry={props.retry ?? (() => {})}
          busy={props.busy}
        />
      </I18nextProvider>,
    );
  });
}

const banner = () => document.querySelector<HTMLElement>("[data-testid='read-failed']");
const button = () => document.querySelector<HTMLButtonElement>("[data-testid='read-failed-retry']");

describe("ReadFailedBanner (D-295)", () => {
  it("shows the existing message and action in an alert in all four languages", () => {
    expect(Object.keys(READ_FAILED).sort()).toEqual([...SUPPORTED_LOCALES].sort());
    for (const locale of SUPPORTED_LOCALES) {
      const instance = localeTestInstance(locale);
      const markup = renderToStaticMarkup(
        <I18nextProvider i18n={instance}>
          <ReadFailedBanner failure={{ readFailed: true }} retry={() => {}} />
        </I18nextProvider>,
      );
      expect(markup, locale).toContain('role="alert"');
      expect(markup, locale).toContain(READ_FAILED[locale]);
      expect(markup, locale).toContain(instance.t("common:error.reload"));
      expect(markup, locale).toContain('data-testid="read-failed-retry"');
      expect(markup, locale).not.toContain(instance.t("common:error.sendFailed"));
    }
  });

  it("calls retry once when the Japanese reload action is clicked", () => {
    const retry = vi.fn();
    draw({ failure: { readFailed: true }, retry });
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED.ja);
    expect(button()?.textContent).toBe("もう一度読み込む");
    expect(button()?.getAttribute("type")).toBe("button");
    expect(unpressable(button())).toBe(false);
    expect(button()?.getAttribute("aria-busy")).toBeNull();
    act(() => button()?.click());
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("marks the action busy and disabled and prevents retry during reload", () => {
    const retry = vi.fn();
    draw({ failure: { readFailed: true }, retry, busy: true });
    expect(button()?.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(button())).toBe(true);
    act(() => button()?.click());
    expect(retry).not.toHaveBeenCalled();
  });

  it("preserves the banner element when only the busy state changes", () => {
    const failure = { readFailed: true };
    draw({ failure });
    const first = banner();
    draw({ failure, busy: true });
    draw({ failure });
    expect(banner()).toBe(first);
  });

  it("replaces the banner on another failure and restores focus to the new retry button", () => {
    const failure = { readFailed: true };
    draw({ failure });
    const first = banner();
    const pressedButton = button();
    act(() => {
      pressedButton?.focus();
      pressedButton?.click();
    });
    draw({ failure, busy: true });
    expect(banner()).toBe(first);
    // A new answer: the read failed again.
    draw({ failure: { readFailed: true } });
    expect(banner()).not.toBe(first);
    expect(first?.isConnected).toBe(false);
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED.ja);
    expect(button()).not.toBe(pressedButton);
    expect(unpressable(button())).toBe(false);
    expect(document.activeElement).toBe(button());
  });

  it("defers replacement during reload and focuses the enabled action after a single update", () => {
    // A vessel that reads two wires: the first answers while the second is still on its way.
    const failure = { readFailed: true };
    draw({ failure });
    const first = banner();
    const pressedButton = button();
    act(() => {
      pressedButton?.focus();
      pressedButton?.click();
    });
    draw({ failure, busy: true });
    const whileBusy = { readFailed: true };
    draw({ failure: whileBusy, busy: true });
    expect(banner()).toBe(first);
    expect(unpressable(button())).toBe(true);
    draw({ failure: whileBusy });
    const redrawn = banner();
    expect(redrawn).not.toBe(first);
    expect(unpressable(button())).toBe(false);
    expect(document.activeElement).toBe(button());
    // The same answer again: nothing more is drawn.
    draw({ failure: whileBusy });
    expect(banner()).toBe(redrawn);
  });

  it("preserves focus moved to another field during a failed retry", () => {
    const failure = { readFailed: true };
    draw({ failure });
    act(() => button()?.click());
    draw({ failure, busy: true });
    const elsewhere = document.querySelector<HTMLInputElement>("[data-testid='elsewhere']");
    act(() => elsewhere?.focus());
    draw({ failure: { readFailed: true } });
    expect(document.activeElement).toBe(elsewhere);
  });

  it("does not take focus when a new failure arrives without a retry", () => {
    draw({ failure: { readFailed: true } });
    const first = banner();
    draw({ failure: { readFailed: true } });
    expect(banner()).not.toBe(first);
    expect(document.activeElement).toBe(document.body);
  });

  it("uses English defaultValue strings instead of raw keys with an empty catalog (ADR-0099)", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={createI18nInstance({ lng: "en", resources: {} })}>
        <ReadFailedBanner failure={{ readFailed: true }} retry={() => {}} />
      </I18nextProvider>,
    );
    expect(markup).toContain(READ_FAILED.en);
    expect(markup).toContain("Reload");
    expect(markup).not.toContain("error.readFailed");
    expect(markup).not.toContain("error.reload");
  });
});
