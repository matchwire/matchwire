// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useFetcher, useLoaderData } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import jaCandidates from "../../locales/ja/candidates.json";
import { settleReturnedFocus } from "../ui/overlay-open-focus.test-helper";
import { RoomDeclinesCard } from "./declines-card";
import { RoomFormEnvProvider } from "./form-env";
import type { RoomDeclineEntry } from "./types";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const decline = (id: string): RoomDeclineEntry =>
  ({
    id,
    kind: "other",
    jobTitle: "SRE Lead",
    agreementId: null,
    note: null,
    resumeAt: null,
    decidedByName: "Taro Recruiter",
    createdAt: "2026-07-10T03:00:00.000Z",
  }) as unknown as RoomDeclineEntry;

let container: HTMLElement;
let root: Root;
/** What the room's read returns: the declines still active. */
let active: RoomDeclineEntry[];

function Host() {
  const entries = useLoaderData() as RoomDeclineEntry[];
  const fetcher = useFetcher();
  return (
    <main>
      <h1 tabIndex={-1} data-testid="heading">
        Hana Smith
      </h1>
      <RoomFormEnvProvider value={{ Form: fetcher.Form }}>
        <RoomDeclinesCard entries={entries} />
      </RoomFormEnvProvider>
    </main>
  );
}

async function mount(entries: RoomDeclineEntry[]): Promise<void> {
  active = entries;
  const router = createMemoryRouter(
    [
      {
        path: "/room",
        loader: () => active,
        action: () => ({ ok: true }),
        HydrateFallback: () => null,
        Component: Host,
      },
    ],
    { initialEntries: ["/room"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  await flush();
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  await settleReturnedFocus();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const byTestId = (id: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${id}']`);

/** Open the question, hold its confirm, press it; the read then returns `left`. */
async function release(id: string, left: RoomDeclineEntry[]): Promise<void> {
  await act(async () => byTestId(`room-decline-release-${id}`)?.click());
  byTestId(`room-decline-release-confirm-${id}`)?.focus();
  active = left;
  await act(async () => byTestId(`room-decline-release-confirm-${id}`)?.click());
  await flush();
  await settleReturnedFocus();
  expect(byTestId(`room-decline-${id}`)).toBeNull();
}

it("focuses the declined section named for the role after removing a row", async () => {
  await mount([decline("d-1"), decline("d-2")]);
  const frame = byTestId("room-declines");
  expect(frame?.hasAttribute("data-list-frame")).toBe(true);
  expect(frame?.getAttribute("tabindex")).toBe("-1");
  const name = document.getElementById(frame?.getAttribute("aria-labelledby") ?? "");
  expect(name?.textContent).toBe(jaCandidates.room.declinesHeading);

  await release("d-1", [decline("d-2")]);
  expect(document.activeElement).toBe(frame);
});

it("focuses the page heading when removing the last declined item also removes its section", async () => {
  await mount([decline("d-1")]);
  await release("d-1", []);
  expect(byTestId("room-declines")).toBeNull();
  expect(document.activeElement).toBe(byTestId("heading"));
});
