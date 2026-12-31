// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { toast } from "../ui/toast";
import { DraftingSettings, type DraftingSettingsData } from "./drafting-settings";

/**
 * “Save” owes its completion toast to the SAVE, not to a render of the
 * in-flight state: the router's transition can drop the `submitting` render
 * under load, and the toast must still come out exactly once. Same contract
 * as the delegation switch (`delegation-ledger.interaction.test.tsx`).
 *
 * Each moment's section owns its own fetcher; the stand-in hands them out in
 * call order (match first, outreach second) and only the match one moves.
 */

type SaveData = { ok: true } | { error: string } | { transportFailed: true } | undefined;
type FetcherFace = { state: "idle" | "submitting" | "loading"; data: SaveData };

const matchFetcher: FetcherFace & { submit: ReturnType<typeof vi.fn> } = {
  state: "idle",
  data: undefined,
  submit: vi.fn(),
};
const outreachFetcher = { state: "idle" as const, data: undefined, submit: vi.fn() };
let fetcherCallCount = 0;

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useFetcher: () => (fetcherCallCount++ % 2 === 0 ? { ...matchFetcher } : { ...outreachFetcher }),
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

const DATA: DraftingSettingsData = {
  instructions: {
    match: { instruction: "Write politely", isDefault: false },
    outreach: { instruction: "Write concisely", isDefault: true },
  },
  defaults: { match: "Default match", outreach: "Write concisely" },
};

let container: HTMLElement;
let root: Root;

function Host() {
  // The host renders before both sections, so the call order restarts here.
  fetcherCallCount = 0;
  return <DraftingSettings data={DATA} action="/api/settings-drafting" />;
}

/** Commit one render with the match section's fetcher showing `face`. */
async function draw(face: FetcherFace): Promise<void> {
  matchFetcher.state = face.state;
  matchFetcher.data = face.data;
  await act(async () =>
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Host />
      </I18nextProvider>,
    ),
  );
}

async function pressSave(): Promise<void> {
  const save = container.querySelector<HTMLButtonElement>("[data-testid='drafting-save-match']");
  if (save === null) throw new Error("save button missing");
  // The press re-renders the section (it clears a dismissed refusal) without
  // the host, so the call order restarts here too.
  fetcherCallCount = 0;
  await act(async () => save.click());
}

beforeEach(() => {
  matchFetcher.state = "idle";
  matchFetcher.data = undefined;
  matchFetcher.submit.mockClear();
  outreachFetcher.submit.mockClear();
  vi.mocked(toast).mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("announces saving once even when rendering skips from idle to loading with success", async () => {
  await draw({ state: "idle", data: undefined });
  await pressSave();
  expect(matchFetcher.submit).toHaveBeenCalledTimes(1);
  expect(outreachFetcher.submit).not.toHaveBeenCalled();
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: matchFetcher.data });
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith({ title: "保存しました。" });
});

it("confirms once after normal submission without repeating on refresh", async () => {
  await draw({ state: "idle", data: undefined });
  await pressSave();
  await draw({ state: "submitting", data: undefined });
  expect(toast).not.toHaveBeenCalled();
  const answer: SaveData = { ok: true };
  await draw({ state: "loading", data: answer });
  await draw({ state: "loading", data: answer });
  await draw({ state: "idle", data: answer });
  await draw({ state: "idle", data: answer });
  expect(toast).toHaveBeenCalledTimes(1);
});

it("ignores the first response while submitting the second save", async () => {
  await draw({ state: "idle", data: undefined });
  await pressSave();
  const first: SaveData = { ok: true };
  await draw({ state: "loading", data: first });
  await draw({ state: "idle", data: first });
  expect(toast).toHaveBeenCalledTimes(1);

  await pressSave();
  await draw({ state: "submitting", data: first });
  expect(toast).toHaveBeenCalledTimes(1);
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: matchFetcher.data });
  expect(toast).toHaveBeenCalledTimes(2);
});

it("shows a banner without a toast on refusal then a toast on successful save", async () => {
  await draw({ state: "idle", data: undefined });
  await pressSave();
  await draw({ state: "loading", data: { error: "Too long." } });
  await draw({ state: "idle", data: matchFetcher.data });
  expect(toast).not.toHaveBeenCalled();
  expect(container.querySelector("[data-testid='drafting-error-match']")?.textContent).toBe(
    "Too long.",
  );

  await pressSave();
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: matchFetcher.data });
  expect(toast).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-testid='drafting-error-match']")).toBeNull();
});

it("shows send-failed in drafting-error without a toast or losing text after disconnection", async () => {
  await draw({ state: "idle", data: undefined });
  const textarea = container.querySelector<HTMLTextAreaElement>("[data-testid='drafting-match']");
  if (textarea === null) throw new Error("textarea missing");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea,
      "Text before expiration",
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await pressSave();
  expect(matchFetcher.submit).toHaveBeenCalledWith(
    { _action: "save", moment: "match", instruction: "Text before expiration" },
    { method: "post", action: "/api/settings-drafting" },
  );
  const cut: SaveData = { transportFailed: true };
  await draw({ state: "loading", data: cut });
  await draw({ state: "idle", data: cut });
  expect(toast).not.toHaveBeenCalled();
  expect(container.querySelector("[data-testid='drafting-error-match']")).toBeNull();
  const banner = container.querySelector(
    "[data-testid='drafting-section-match'] [data-testid='send-failed']",
  );
  expect(banner?.getAttribute("role")).toBe("alert");
  // The other moment's section has its own fetcher and says nothing.
  expect(
    container.querySelector(
      "[data-testid='drafting-section-outreach'] [data-testid='send-failed']",
    ),
  ).toBeNull();
  expect(
    container.querySelector<HTMLTextAreaElement>("[data-testid='drafting-match']")?.value,
  ).toBe("Text before expiration");

  await pressSave();
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: matchFetcher.data });
  expect(toast).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
});

it("spins and focuses only the activated section's Save button and retains focus after success (D-403)", async () => {
  await draw({ state: "idle", data: undefined });
  const hand = (testId: string): HTMLButtonElement => {
    const element = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
    if (element === null) throw new Error(`${testId} missing`);
    return element;
  };
  const save = hand("drafting-save-match");
  save.focus();
  await pressSave();
  await draw({ state: "submitting", data: undefined });
  expect(hand("drafting-save-match")).toBe(save);
  expect(save.getAttribute("aria-busy")).toBe("true");
  expect(save.getAttribute("aria-disabled")).toBe("true");
  expect(save.hasAttribute("disabled")).toBe(false);
  expect(save.querySelector(".animate-spin")).not.toBeNull();
  expect(document.activeElement).toBe(save);
  for (const other of [
    "drafting-save-outreach",
    "drafting-reset-match",
    "drafting-reset-outreach",
  ]) {
    expect(hand(other).getAttribute("aria-busy")).toBeNull();
    expect(hand(other).querySelector(".animate-spin")).toBeNull();
  }

  await draw({ state: "idle", data: { ok: true } });
  expect(hand("drafting-save-match")).toBe(save);
  expect(save.getAttribute("aria-busy")).toBeNull();
  expect(save.getAttribute("aria-disabled")).toBeNull();
  expect(document.activeElement).toBe(save);
});
