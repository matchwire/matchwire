// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { toast } from "../ui/toast";
import { ReplyAssistSetting } from "./reply-assist-setting";

/**
 * The reply assistance setting (ADR-0281): the notice a person reads, the
 * state in words, and what each press of the switch sends. `useFetcher` is
 * replaced so the test reads the submission itself and can draw each frame
 * the router can produce (the delegation ledger test's reason).
 */

type SaveData = { ok: true } | { error: string } | undefined;
type FetcherFace = { state: "idle" | "submitting" | "loading"; data: SaveData };

const fetcher: FetcherFace & { submit: ReturnType<typeof vi.fn> } = {
  state: "idle",
  data: undefined,
  submit: vi.fn(),
};

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useFetcher: () => ({ ...fetcher }),
}));

vi.mock("../ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

async function draw(enabled: boolean, face: FetcherFace = { state: "idle", data: undefined }) {
  fetcher.state = face.state;
  fetcher.data = face.data;
  await act(async () =>
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <ReplyAssistSetting replyAssist={{ enabled }} action="/api/settings-ai" />
      </I18nextProvider>,
    ),
  );
}

const toggle = (): HTMLButtonElement => {
  const element = container.querySelector<HTMLButtonElement>("[data-testid='reply-assist-toggle']");
  if (element === null) throw new Error("switch missing");
  return element;
};
const stateWord = (): string | null =>
  container.querySelector("[data-testid='reply-assist-state']")?.textContent ?? null;

beforeEach(() => {
  fetcher.state = "idle";
  fetcher.data = undefined;
  fetcher.submit.mockClear();
  vi.mocked(toast).mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("shows what is sent, to whom, why, who sees the result and that it can be stopped, above a switch named by its label", async () => {
  await draw(false);
  const section = container.querySelector("[data-testid='reply-assist-setting']");
  expect(section?.getAttribute("aria-label")).toBe("返信の下書き");
  const notice = container.querySelector("[data-testid='reply-assist-notice']")?.textContent ?? "";
  expect(notice).toContain("企業から届いた直近のメッセージ");
  expect(notice).toContain("AIモデルを提供するAnthropicへ送ります");
  expect(notice).toContain("氏名、連絡先、希望条件は含めません");
  expect(notice).toContain(
    "返信の下書きを作ることと、企業から尋ねられたプロフィールの項目を見つけること",
  );
  expect(notice).toContain("AIモデルの学習に使いません");
  expect(notice).toContain("自分にだけ表示されます");
  expect(notice).toContain("メッセージの受け取り、返信、通知はこれまでどおり使えます");
  expect(toggle().getAttribute("role")).toBe("switch");
  const labelledBy = toggle().getAttribute("aria-labelledby") ?? "";
  expect(container.querySelector(`[id='${labelledBy}']`)?.textContent).toBe(
    "企業からメッセージが届いたときに返信の下書きを用意する",
  );
});

it("says the state in words and sends the consent with the notice version when turned on", async () => {
  await draw(false);
  expect(stateWord()).toBe("用意しない");
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle().click());
  expect(fetcher.submit).toHaveBeenCalledTimes(1);
  expect(fetcher.submit).toHaveBeenCalledWith(
    { _action: "save-reply-assist", enabled: "1", consent: "1" },
    { method: "post", action: "/api/settings-ai" },
  );
  // The switch shows the server's state, never an optimistic flip.
  expect(toggle().getAttribute("aria-checked")).toBe("false");
});

it("sends the stop with no version when turned off", async () => {
  await draw(true);
  expect(stateWord()).toBe("用意する");
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle().click());
  expect(fetcher.submit).toHaveBeenCalledWith(
    { _action: "save-reply-assist", enabled: "0" },
    { method: "post", action: "/api/settings-ai" },
  );
});

it("confirms a save once, and a refusal lands in the section's banner without a toast", async () => {
  await draw(false);
  await act(async () => toggle().click());
  await draw(false, { state: "loading", data: { ok: true } });
  await draw(true, { state: "idle", data: { ok: true } });
  await draw(true, { state: "idle", data: { ok: true } });
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith({ title: "保存しました。" });

  vi.mocked(toast).mockClear();
  await act(async () => toggle().click());
  await draw(true, { state: "idle", data: { error: "この画面の説明が変わりました。" } });
  expect(toast).not.toHaveBeenCalled();
  expect(container.querySelector("[data-testid='reply-assist-save-error']")?.textContent).toBe(
    "この画面の説明が変わりました。",
  );
});

it("holds the switch while a save is in flight", async () => {
  await draw(false, { state: "submitting", data: undefined });
  // The pressed switch keeps the focus: it is dimmed through aria, and a second press sends nothing.
  expect(toggle().getAttribute("aria-disabled")).toBe("true");
  expect(toggle().getAttribute("aria-busy")).toBe("true");
  await act(async () => toggle().click());
  expect(fetcher.submit).not.toHaveBeenCalled();
});
