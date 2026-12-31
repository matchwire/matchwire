// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { toast } from "../ui/toast";
import { DelegationLedger, type DelegationLedgerData } from "./delegation-ledger";

/**
 * The completion toast of the delegation switch is owed to the SAVE, not to a
 * render of the in-flight state. The router wraps its state updates in a
 * transition, so under load the `submitting` render can be dropped entirely:
 * the person's screen goes idle → loading (with the answer) → idle. The toast
 * must come out exactly once on every ordering the router can produce.
 *
 * `useFetcher` is replaced because jsdom's `act()` flushes each update on its
 * own — a real router cannot be made to skip `submitting` deterministically.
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

const LEDGER: DelegationLedgerData = {
  dormant: false,
  enabled: false,
};

let container: HTMLElement;
let root: Root;

/** Commit one render with the fetcher showing `face` — one frame the person's screen drew. */
async function draw(face: FetcherFace): Promise<void> {
  fetcher.state = face.state;
  fetcher.data = face.data;
  await act(async () =>
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <DelegationLedger ledger={{ ...LEDGER }} action="/api/settings-ai" />
      </I18nextProvider>,
    ),
  );
}

async function press(): Promise<void> {
  const toggle = container.querySelector<HTMLButtonElement>("[data-testid='ledger-toggle-slots']");
  if (toggle === null) throw new Error("switch missing");
  await act(async () => toggle.click());
}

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

it("announces saving once even when rendering skips from idle to loading with success", async () => {
  await draw({ state: "idle", data: undefined });
  await press();
  expect(fetcher.submit).toHaveBeenCalledTimes(1);
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: fetcher.data });
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith({ title: "保存しました。" });
});

it("confirms once after normal submission without repeating on refresh", async () => {
  await draw({ state: "idle", data: undefined });
  await press();
  await draw({ state: "submitting", data: undefined });
  expect(toast).not.toHaveBeenCalled();
  const answer: SaveData = { ok: true };
  await draw({ state: "loading", data: answer });
  await draw({ state: "loading", data: answer });
  await draw({ state: "idle", data: answer });
  await draw({ state: "idle", data: answer });
  expect(toast).toHaveBeenCalledTimes(1);
});

it("confirms two consecutive saves even when the second skips submission rendering with a stale response", async () => {
  await draw({ state: "idle", data: undefined });
  await press();
  await draw({ state: "submitting", data: undefined });
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: fetcher.data });
  expect(toast).toHaveBeenCalledTimes(1);

  await press();
  expect(fetcher.submit).toHaveBeenCalledTimes(2);
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: fetcher.data });
  expect(toast).toHaveBeenCalledTimes(2);
});

it("ignores the first response while submitting the second save", async () => {
  await draw({ state: "idle", data: undefined });
  await press();
  const first: SaveData = { ok: true };
  await draw({ state: "loading", data: first });
  await draw({ state: "idle", data: first });
  expect(toast).toHaveBeenCalledTimes(1);

  await press();
  await draw({ state: "submitting", data: first });
  expect(toast).toHaveBeenCalledTimes(1);
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: fetcher.data });
  expect(toast).toHaveBeenCalledTimes(2);
});

it("shows a banner without a toast on refusal then a toast on successful save", async () => {
  await draw({ state: "idle", data: undefined });
  await press();
  await draw({ state: "loading", data: { error: "Could not save." } });
  await draw({ state: "idle", data: fetcher.data });
  expect(toast).not.toHaveBeenCalled();
  expect(container.querySelector("[data-testid='ledger-save-error']")?.textContent).toBe(
    "Could not save.",
  );

  await press();
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: fetcher.data });
  expect(toast).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-testid='ledger-save-error']")).toBeNull();
});

it("retains focus on the switch without native disabled and blocks duplicate submissions while pending", async () => {
  await draw({ state: "idle", data: undefined });
  const toggle = container.querySelector<HTMLButtonElement>("[data-testid='ledger-toggle-slots']");
  if (toggle === null) throw new Error("switch missing");
  toggle.focus();
  await press();
  await draw({ state: "submitting", data: undefined });

  expect(toggle.hasAttribute("disabled")).toBe(false);
  expect(toggle.getAttribute("aria-disabled")).toBe("true");
  expect(toggle.getAttribute("aria-busy")).toBe("true");
  expect(document.activeElement).toBe(toggle);
  await press();
  expect(fetcher.submit).toHaveBeenCalledTimes(1);

  await draw({ state: "loading", data: { ok: true } });
  expect(toggle.getAttribute("aria-busy")).toBe("true");
  await draw({ state: "idle", data: fetcher.data });
  expect(toggle.hasAttribute("aria-disabled")).toBe(false);
  expect(toggle.hasAttribute("aria-busy")).toBe(false);
  expect(document.activeElement).toBe(toggle);
});

it("suppresses toasts for existing responses without activation", async () => {
  await draw({ state: "idle", data: { ok: true } });
  await draw({ state: "loading", data: { ok: true } });
  await draw({ state: "idle", data: { ok: true } });
  expect(toast).not.toHaveBeenCalled();
});
