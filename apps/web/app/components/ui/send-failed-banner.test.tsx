// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18nInstance } from "../../i18n/instance";
import { SUPPORTED_LOCALES } from "../../i18n/config";
import { jaTestInstance, localeTestInstance } from "../../i18n/test-instance";
import { clearLastSend, guardTransport } from "../../lib/transport-failure";
import { thrownRouteError } from "../shell/route-error-test-fixture";
import { SendFailedBanner } from "./send-failed-banner";
import { unpressable } from "../../testing/unpressable";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SENT_FAILED = "送れませんでした。通信を確認して、もう一度お試しください。";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("SendFailedBanner", () => {
  it("shows an alert when sending fails and omits the button without retry", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <SendFailedBanner />
      </I18nextProvider>,
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain(SENT_FAILED);
    expect(markup).toContain('data-testid="send-failed"');
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("もう一度試す");
  });

  /**
   * The Banner on a rail whose `busy` the test moves, with one other control
   * beside it. `"other"` draws it without the hand, as a page does while its
   * last cut-off send is another hand's.
   */
  function mountOnRail(send: () => boolean) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const draw = (busy: boolean | "other") =>
      act(() => {
        root?.render(
          <I18nextProvider i18n={jaTestInstance()}>
            <SendFailedBanner
              retry={busy === "other" ? undefined : { send, busy }}
              data-testid="brief-send-failed"
            />
            <button type="button" data-testid="elsewhere" />
          </I18nextProvider>,
        );
      });
    draw(false);
    const button = container.querySelector<HTMLButtonElement>(
      "[data-testid='brief-send-failed-retry']",
    );
    if (button === null) throw new Error("retry button missing");
    return { draw, button };
  }

  it("calls retry once, disables it during submission and spins only for its own accepted retry (D-360)", () => {
    let accepts = true;
    const send = vi.fn(() => accepts);
    const { draw, button } = mountOnRail(send);
    expect(button.textContent).toBe("もう一度試す");
    expect(button.getAttribute("type")).toBe("button");
    expect(unpressable(button)).toBe(false);
    expect(button.getAttribute("aria-busy")).toBeNull();

    // (a) Another hand's send on the same rail: not pressable, not spinning.
    draw(true);
    expect(unpressable(button)).toBe(true);
    expect(button.getAttribute("aria-busy")).toBeNull();
    draw(false);

    // (b) Its own accepted resend: disabled and busy until the rail idles.
    act(() => button.click());
    expect(send).toHaveBeenCalledTimes(1);
    draw(true);
    expect(unpressable(button)).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    draw(false);
    expect(unpressable(button)).toBe(false);
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(container?.querySelector("[data-testid='brief-send-failed']")?.textContent).toContain(
      SENT_FAILED,
    );

    // (c) A press the rail did not take is not remembered.
    accepts = false;
    act(() => button.click());
    expect(send).toHaveBeenCalledTimes(2);
    draw(true);
    expect(button.getAttribute("aria-busy")).toBeNull();
  });

  it("restores lost focus to retry after another failure but respects manual focus changes (D-360)", () => {
    const { draw, button } = mountOnRail(() => true);
    button.focus();
    act(() => button.click());
    // The focus fell onto the page while the resend was out: a browser that
    // did not keep it on the spinning button. The fall is made by hand.
    button.blur();
    draw(true);
    expect(document.activeElement).toBe(document.body);
    draw(false);
    expect(document.activeElement).toBe(button);

    // The new failure reaches the page a render before the rail's answer does:
    // the Banner passes through speaking for another hand, and the focus
    // still returns once its own hand is back and the rail is idle.
    act(() => button.click());
    button.blur();
    draw(true);
    draw("other");
    draw(true);
    expect(document.activeElement).toBe(document.body);
    draw(false);
    const redrawn = container?.querySelector("[data-testid='brief-send-failed-retry']");
    expect(document.activeElement).toBe(redrawn);

    const elsewhere = container?.querySelector<HTMLButtonElement>("[data-testid='elsewhere']");
    act(() => (redrawn as HTMLButtonElement).click());
    draw(true);
    elsewhere?.focus();
    draw(false);
    expect(document.activeElement).toBe(elsewhere);
  });

  const TOO_LARGE = {
    ja: "送った内容が大きすぎて受け付けられませんでした。内容を減らして、もう一度お試しください。",
    en: "What you sent was too large to accept. Reduce it and try again.",
    "zh-Hans": "发送的内容过大，无法受理。请减少内容后重试。",
    "zh-Hant": "傳送的內容過大，無法受理。請減少內容後再試一次。",
  } as const;

  it("alerts in all four languages without offering retry for oversized requests", () => {
    expect(Object.keys(TOO_LARGE).sort()).toEqual([...SUPPORTED_LOCALES].sort());
    for (const locale of SUPPORTED_LOCALES) {
      const instance = localeTestInstance(locale);
      const markup = renderToStaticMarkup(
        <I18nextProvider i18n={instance}>
          <SendFailedBanner
            failed={{ transportFailed: true, tooLarge: true }}
            retry={{ send: () => true, busy: false }}
          />
        </I18nextProvider>,
      );
      expect(markup, locale).toContain('role="alert"');
      expect(markup, locale).toContain(TOO_LARGE[locale]);
      expect(markup, locale).not.toContain(instance.t("common:error.sendFailed"));
      expect(markup, locale).not.toContain("<button");
    }
  });

  it("uses the supplied response and shows the usual message and retry for network failures", async () => {
    // The page's last cut-off send is a size refusal; this seat's own answer is not.
    const refused = await thrownRouteError(null, { status: 413 });
    await guardTransport(async () => {
      throw refused;
    });
    const own = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <SendFailedBanner
          failed={{ transportFailed: true }}
          retry={{ send: () => true, busy: false }}
        />
      </I18nextProvider>,
    );
    expect(own).toContain(SENT_FAILED);
    expect(own).toContain("もう一度試す");
    clearLastSend();
  });

  it("falls back to English defaultValue for oversized requests without a catalog (ADR-0099)", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={createI18nInstance({ lng: "en", resources: {} })}>
        <SendFailedBanner failed={{ transportFailed: true, tooLarge: true }} />
      </I18nextProvider>,
    );
    expect(markup).toContain(TOO_LARGE.en);
    expect(markup).not.toContain("error.sendTooLarge");
  });

  it("uses English defaultValue strings instead of raw keys with an empty catalog (ADR-0099)", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={createI18nInstance({ lng: "en", resources: {} })}>
        <SendFailedBanner retry={{ send: () => true, busy: false }} />
      </I18nextProvider>,
    );
    expect(markup).toContain("Could not send. Check your connection and try again.");
    expect(markup).toContain("Try again");
    expect(markup).not.toContain("error.sendFailed");
    expect(markup).not.toContain("action.retry");
  });
});
