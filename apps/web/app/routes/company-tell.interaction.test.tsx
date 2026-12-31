// @vitest-environment jsdom
import { ORG_BRIEF_DEFAULT_CATEGORIES } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaCompany from "../locales/ja/company.json";
import type { Route } from "./+types/company-tell";
import CompanyTellPage, { clientAction } from "./company-tell";
import { clearLastSend } from "../lib/transport-failure";
import { unpressable } from "../testing/unpressable";
import { readBeforeOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ROW_ID = "00000000-0000-4000-9000-000000000001";

type LoaderData = Route.ComponentProps["loaderData"];

const ROW_TEXT = "Can explain design decisions";

function loaderData(): LoaderData {
  return {
    metaTitle: "What to tell as a company — matchwire",
    version: loaderVersion,
    rows: [{ id: ROW_ID, category: "meet", text: loaderRowText }],
  } as unknown as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
let loaderRuns: number;
/** The version the mock loader hands back — bumped by a test to model a moved document. */
let loaderVersion: number;
/** The row's text the mock loader hands back — changed by a test to model another writer. */
let loaderRowText: string;

/** A response that never arrives: the line drops before the server's verdict (D-248). */
const CUT = Symbol("cut");

function Host() {
  const data_ = useLoaderData() as LoaderData;
  return <CompanyTellPage {...({ loaderData: data_ } as unknown as Route.ComponentProps)} />;
}

async function mount(): Promise<void> {
  received = [];
  responses = [];
  loaderRuns = 0;
  loaderVersion = 1;
  loaderRowText = ROW_TEXT;
  router = createMemoryRouter(
    [
      {
        path: "/company/tell",
        loader: (): LoaderData => {
          loaderRuns += 1;
          return loaderData();
        },
        // The framework's seat: the route's REAL `clientAction` over a
        // `serverAction` the test answers — or cuts off (`CUT`).
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              const next = responses.shift();
              if (next === CUT) throw new TypeError("Failed to fetch");
              return next ?? { ok: true, intent: "add-row", behindCount: 0 };
            },
          } as unknown as Parameters<typeof clientAction>[0]),
        HydrateFallback: () => null,
        Component: Host,
      },
      { path: "/company", Component: () => <p data-testid="company-landing">company</p> },
    ],
    { initialEntries: ["/company/tell"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    );
  });
  // The initial loader resolves asynchronously; settle before interacting.
  await flush();
}

afterEach(async () => {
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  act(() => {
    root.unmount();
  });
  container.remove();
  // A send a test left cut off belongs to that test's page alone.
  clearLastSend();
});

/** Let the router process a response/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

function toasts(text: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

/** React controlled textareas need the native value setter plus an input event. */
async function setTextareaValue(testId: string, value: string): Promise<void> {
  const textarea = byTestId(testId) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("shows one savedBehind toast on add-row with positive behindCount and clears only that category (AC3)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  // Fill TWO categories; only the submitting one may clear.
  await setTextareaValue("company-tell-add-meet", "Can visit customer sites");
  await setTextareaValue("company-tell-add-decline", "Never judge by gaps in work history alone");
  responses.push({ ok: true, intent: "add-row", behindCount: 2, category: "meet" });
  await click("company-tell-add-submit-meet");
  await flush();

  expect(received[0]).toEqual({
    intent: "add-row",
    category: "meet",
    text: "Can visit customer sites",
  });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(toasts("保存しました。求人2件が再確認待ちになりました。")).toHaveLength(1);
  // Only the submitting category cleared.
  expect((byTestId("company-tell-add-meet") as HTMLTextAreaElement).value).toBe("");
  expect((byTestId("company-tell-add-decline") as HTMLTextAreaElement).value).toBe(
    "Never judge by gaps in work history alone",
  );
});

it("shows one savedClean toast and closes editing on update-row with zero behindCount (AC3)", async () => {
  await mount();

  await click("company-tell-row-edit");
  await setTextareaValue(`company-tell-edit-${ROW_ID}`, "Can document design decisions");
  responses.push({ ok: true, intent: "update-row", behindCount: 0 });
  await click("company-tell-edit-save");
  await flush();

  expect(received[0]).toEqual({
    intent: "update-row",
    rowId: ROW_ID,
    expectedVersion: "1",
    openedText: ROW_TEXT,
    text: "Can document design decisions",
  });
  expect(toasts(jaCompany.companyTell.savedClean)).toHaveLength(1);
  expect(container.querySelector(`[data-testid='company-tell-edit-${ROW_ID}']`)).toBeNull();
});

it("shows lint 400 in company-tell-error and retains input without a toast (AC3)", async () => {
  await mount();

  await setTextareaValue("company-tell-add-avoid", "Prohibited wording itself");
  responses.push(
    data(
      {
        intent: "add-row",
        error:
          "Cannot save prohibited criteria. Avoid this phrase: Prohibited wording itself. Describe the applicant’s aptitude, ability, experience or working conditions instead.",
      },
      { status: 400 },
    ),
  );
  await click("company-tell-add-submit-avoid");
  await flush();

  expect(byTestId("company-tell-error").textContent).toContain("Cannot save prohibited criteria");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect((byTestId("company-tell-add-avoid") as HTMLTextAreaElement).value).toBe(
    "Prohibited wording itself",
  );
});

const LEAVE_CONFIRM = "保存していない変更があります。このページを離れますか？";

it("AC8: shows editing status and warns on leaving until edits are canceled", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  expect(container.querySelector("[data-testid='company-tell-editing-meet']")).toBeNull();

  await click("company-tell-row-edit");
  await setTextareaValue(`company-tell-edit-${ROW_ID}`, "Can document design decisions");
  expect(byTestId("company-tell-editing-meet").textContent).toBe("編集中");
  await act(async () => {
    await router.navigate("/company");
  });
  expect(confirm).toHaveBeenCalledWith(LEAVE_CONFIRM);
  expect(router.state.location.pathname).toBe("/company/tell");
  expect((byTestId(`company-tell-edit-${ROW_ID}`) as HTMLTextAreaElement).value).toBe(
    "Can document design decisions",
  );

  const cancel = Array.from(
    byTestId("company-tell-section-meet").querySelectorAll<HTMLButtonElement>("button"),
  ).find((button) => button.textContent === jaCompany.form.cancel);
  if (cancel === undefined) throw new Error("cancel missing");
  await act(async () => cancel.click());
  expect(container.querySelector("[data-testid='company-tell-editing-meet']")).toBeNull();
  await act(async () => {
    await router.navigate("/company");
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe("/company");
  vi.restoreAllMocks();
});

it("AC8: marks nonempty additions as editing and warns on leaving until saved", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

  await setTextareaValue("company-tell-add-decline", "Never judge by gaps in work history alone");
  expect(byTestId("company-tell-editing-decline").textContent).toBe("編集中");
  expect(container.querySelector("[data-testid='company-tell-editing-meet']")).toBeNull();
  await act(async () => {
    await router.navigate("/company");
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe("/company/tell");

  responses.push({ ok: true, intent: "add-row", behindCount: 0, category: "decline" });
  await click("company-tell-add-submit-decline");
  await flush();
  expect(toasts(jaCompany.companyTell.savedClean)).toHaveLength(1);
  expect(container.querySelector("[data-testid='company-tell-editing-decline']")).toBeNull();
  await act(async () => {
    await router.navigate("/company");
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe("/company");
  vi.restoreAllMocks();
});

/** Hold the next action answer until the returned release is called. */
function holdNextResponse(): (value: unknown) => Promise<void> {
  let release: (value: unknown) => void = () => {};
  responses.push(new Promise((resolve) => (release = resolve)));
  return async (value) => {
    await act(async () => release(value));
    await flush();
  };
}

/** Every hand on the page's rail: the five adds and the one row's edit and delete. */
const ALL_HANDS = [
  ...ORG_BRIEF_DEFAULT_CATEGORIES.map((category) => `company-tell-add-submit-${category}`),
  "company-tell-row-edit",
  "company-tell-row-delete",
];

/** Which hands are disabled and which wear the Spinner, by testid. */
function railFace(): { disabled: string[]; busy: string[] } {
  const hands = ALL_HANDS.map((id) => [id, byTestId(id) as HTMLButtonElement] as const);
  return {
    disabled: hands.filter(([, el]) => unpressable(el)).map(([id]) => id),
    busy: hands.filter(([, el]) => el.getAttribute("aria-busy") === "true").map(([id]) => id),
  };
}

it("AC11: disables all actions but marks only the submitted addition busy until the response (D-253)", async () => {
  await mount();
  const release = holdNextResponse();
  await setTextareaValue("company-tell-add-meet", "Can visit customer sites");
  await click("company-tell-add-submit-meet");
  expect(railFace()).toEqual({ disabled: ALL_HANDS, busy: ["company-tell-add-submit-meet"] });

  await release({ ok: true, intent: "add-row", behindCount: 0, category: "meet" });
  expect(railFace()).toEqual({ disabled: [], busy: [] });

  // An open row editor's save is a hand on the same rail.
  await click("company-tell-row-edit");
  const save = byTestId("company-tell-edit-save") as HTMLButtonElement;
  const releaseAgain = holdNextResponse();
  await setTextareaValue("company-tell-add-decline", "Never judge by gaps in work history alone");
  await click("company-tell-add-submit-decline");
  expect(unpressable(save)).toBe(true);
  await releaseAgain({ ok: true, intent: "add-row", behindCount: 0, category: "decline" });
  expect(unpressable(save)).toBe(false);
});

it("shows progress only on the active delete or restored edit action and disables others (D-253)", async () => {
  await mount();
  const releaseDelete = holdNextResponse();
  await click("company-tell-row-delete");
  expect(railFace()).toEqual({ disabled: ALL_HANDS, busy: ["company-tell-row-delete"] });
  await releaseDelete({ ok: true, intent: "delete-row", behindCount: 0 });
  expect(railFace()).toEqual({ disabled: [], busy: [] });

  await click("company-tell-row-edit");
  await setTextareaValue(`company-tell-edit-${ROW_ID}`, "Can document design decisions");
  const releaseSave = holdNextResponse();
  await click("company-tell-edit-save");
  expect(container.querySelector(`[data-testid='company-tell-edit-${ROW_ID}']`)).toBeNull();
  expect(railFace()).toEqual({ disabled: ALL_HANDS, busy: ["company-tell-row-edit"] });
  await releaseSave({ ok: true, intent: "update-row", behindCount: 0 });
  expect(railFace()).toEqual({ disabled: [], busy: [] });
});

const TELL_CONFLICT_COPY = jaCompany.errors.tellConflict;

it("AC5: sends loader version as expectedVersion only for edits and deletions", async () => {
  await mount();

  responses.push({ ok: true, intent: "delete-row", behindCount: 0 });
  await click("company-tell-row-delete");
  await flush();
  expect(received[0]).toEqual({ intent: "delete-row", rowId: ROW_ID, expectedVersion: "1" });

  await setTextareaValue("company-tell-add-salary", "Up to 9 million yen");
  responses.push({ ok: true, intent: "add-row", behindCount: 0, category: "salary" });
  await click("company-tell-add-submit-salary");
  await flush();
  expect(received[1]).toEqual({
    intent: "add-row",
    category: "salary",
    text: "Up to 9 million yen",
  });
  expect(received[1]).not.toHaveProperty("expectedVersion");
});

it("AC6: preserves rejected text and version after a 409 without reloading or toasting and advances version after a successful addition", async () => {
  await mount();
  expect(loaderRuns).toBe(1);
  const refused = "Sentence B";

  await click("company-tell-row-edit");
  await setTextareaValue(`company-tell-edit-${ROW_ID}`, refused);
  responses.push(data({ intent: "update-row", error: TELL_CONFLICT_COPY }, { status: 409 }));
  await click("company-tell-edit-save");
  await flush();

  expect(received[0]).toMatchObject({ intent: "update-row", expectedVersion: "1", text: refused });
  expect(loaderRuns).toBe(1);
  const banner = byTestId("company-tell-error");
  expect(banner.textContent).toBe(TELL_CONFLICT_COPY);
  expect(banner.getAttribute("role")).toBe("alert");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // The editor closed (dispatch semantics); the row reads the loader's text.
  expect(container.querySelector(`[data-testid='company-tell-edit-${ROW_ID}']`)).toBeNull();
  expect(byTestId(`company-tell-row-${ROW_ID}`).textContent).toContain(ROW_TEXT);

  // “Edit” brings the refused text back; pressing save again carries the same version.
  await click("company-tell-row-edit");
  expect((byTestId(`company-tell-edit-${ROW_ID}`) as HTMLTextAreaElement).value).toBe(refused);
  responses.push(data({ intent: "update-row", error: TELL_CONFLICT_COPY }, { status: 409 }));
  await click("company-tell-edit-save");
  await flush();
  expect(received[1]).toMatchObject({ intent: "update-row", expectedVersion: "1", text: refused });
  expect(loaderRuns).toBe(1);

  // An add that lands revalidates (the mock now reads version 2); the editor's
  // next send carries the moved version (R5).
  loaderVersion = 2;
  await setTextareaValue("company-tell-add-decline", "Never judge by gaps in work history alone");
  responses.push({ ok: true, intent: "add-row", behindCount: 0, category: "decline" });
  await click("company-tell-add-submit-decline");
  await flush();
  expect(loaderRuns).toBe(2);
  await click("company-tell-row-edit");
  responses.push({ ok: true, intent: "update-row", behindCount: 0 });
  await click("company-tell-edit-save");
  await flush();
  expect(received[3]).toMatchObject({ intent: "update-row", expectedVersion: "2" });
});

/** The open row editor's “Cancel”. */
async function cancelEdit(): Promise<void> {
  const cancel = Array.from(
    byTestId(`company-tell-edit-${ROW_ID}`).closest("form")?.querySelectorAll("button") ?? [],
  ).find((button) => button.textContent === jaCompany.form.cancel);
  if (cancel === undefined) throw new Error("cancel missing");
  await act(async () => cancel.click());
}

/** Another writer's sentence arrives with this tab's landed add: the page reads again. */
async function addLandsOver(rowText: string, version: number): Promise<void> {
  loaderRowText = rowText;
  loaderVersion = version;
  await setTextareaValue("company-tell-add-decline", `Additional row ${version}`);
  responses.push({ ok: true, intent: "add-row", behindCount: 0, category: "decline" });
  await click("company-tell-add-submit-decline");
  await flush();
}

it("D-432: preserves openedText across reload after rejection until cancel and reopen", async () => {
  await mount();
  await click("company-tell-row-edit");
  await setTextareaValue(`company-tell-edit-${ROW_ID}`, "Sentence B");
  responses.push(data({ intent: "update-row", error: TELL_CONFLICT_COPY }, { status: 409 }));
  await click("company-tell-edit-save");
  await flush();
  expect(received[0]).toMatchObject({ expectedVersion: "1", openedText: ROW_TEXT });

  // Another writer's sentence reaches the page with this tab's add.
  await addLandsOver("Sentence A", 2);
  expect(byTestId(`company-tell-row-${ROW_ID}`).textContent).toContain("Sentence A");
  await click("company-tell-row-edit");
  expect((byTestId(`company-tell-edit-${ROW_ID}`) as HTMLTextAreaElement).value).toBe("Sentence B");
  responses.push(data({ intent: "update-row", error: TELL_CONFLICT_COPY }, { status: 409 }));
  await click("company-tell-edit-save");
  await flush();
  expect(received[2]).toMatchObject({
    intent: "update-row",
    expectedVersion: "2",
    openedText: ROW_TEXT,
    text: "Sentence B",
  });

  // “Cancel” drops the draft: the next edit begins on the row's current text.
  await click("company-tell-row-edit");
  await cancelEdit();
  // The row moves again after the cancel: the next edit begins on that text.
  await addLandsOver("Next sentence A", 3);
  await click("company-tell-row-edit");
  expect((byTestId(`company-tell-edit-${ROW_ID}`) as HTMLTextAreaElement).value).toBe(
    "Next sentence A",
  );
  responses.push({ ok: true, intent: "update-row", behindCount: 0 });
  await click("company-tell-edit-save");
  await flush();
  expect(received[4]).toMatchObject({ expectedVersion: "3", openedText: "Next sentence A" });
});

it("D-432: starts clean edits with the current normalized text after refresh or saving", async () => {
  await mount();
  // Never touched here; another writer's sentence arrives with this tab's add.
  await addLandsOver("Sentence A", 2);
  await click("company-tell-row-edit");
  expect((byTestId(`company-tell-edit-${ROW_ID}`) as HTMLTextAreaElement).value).toBe("Sentence A");
  await setTextareaValue(`company-tell-edit-${ROW_ID}`, "Sentence A\nAdded line ");
  // The stored text is trimmed and keeps the CRLF the form posted.
  loaderRowText = "Sentence A\r\nAdded line";
  loaderVersion = 3;
  responses.push({ ok: true, intent: "update-row", behindCount: 0 });
  await click("company-tell-edit-save");
  await flush();
  expect(received[1]).toMatchObject({ expectedVersion: "2", openedText: "Sentence A" });

  // The own save landed and the page read it back: the edit now stands on it,
  // so the next edit is not refused by the tab's own save…
  await click("company-tell-row-edit");
  responses.push({ ok: true, intent: "update-row", behindCount: 0 });
  await click("company-tell-edit-save");
  await flush();
  expect(received[2]).toMatchObject({
    expectedVersion: "3",
    openedText: "Sentence A\r\nAdded line",
  });

  // …and a later write elsewhere opens “Edit” on the newer text.
  await addLandsOver("Sentence C", 5);
  await click("company-tell-row-edit");
  expect((byTestId(`company-tell-edit-${ROW_ID}`) as HTMLTextAreaElement).value).toBe("Sentence C");
});

/** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
async function beat(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A press as the keyboard makes it: the hand holds the focus when it is pressed. */
async function press(hand: HTMLElement): Promise<void> {
  hand.focus();
  await act(async () => hand.click());
}

it("focuses row text after opening and restores edit focus on cancel or save", async () => {
  await mount();
  const door = () => byTestId("company-tell-row-edit");
  await readBeforeOverlayOpenFocus(
    () => press(door()),
    () => expect(document.activeElement).toBe(document.body),
  );
  await beat();
  expect(document.activeElement).toBe(byTestId(`company-tell-edit-${ROW_ID}`));

  const cancel = Array.from(container.querySelectorAll<HTMLButtonElement>("form button")).find(
    (button) => button.textContent === jaCompany.form.cancel,
  );
  if (cancel === undefined) throw new Error("cancel missing");
  await act(async () => cancel.click());
  await beat();
  expect(document.activeElement).toBe(door());

  // A save closes the editor as it is sent: the “Edit” it gives back spins
  // and holds the focus through the send and after it.
  await press(door());
  await beat();
  const release = holdNextResponse();
  await click("company-tell-edit-save");
  await beat();
  expect(document.activeElement).toBe(door());
  expect(door().getAttribute("aria-busy")).toBe("true");
  await release({ ok: true, intent: "update-row", behindCount: 0 });
  await beat();
  expect(document.activeElement).toBe(door());
});

it("clears the draft, editing state and navigation warning after a successful retry", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await setTextareaValue("company-tell-add-decline", "Never judge by gaps in work history alone");
  responses.push(CUT);
  await click("company-tell-add-submit-decline");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();
  expect(byTestId("company-tell-editing-decline").textContent).toBe("編集中");

  responses.push({ ok: true, intent: "add-row", behindCount: 0, category: "decline" });
  await click("send-failed-retry");
  await flush();
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(received[0]);
  expect(toasts(jaCompany.companyTell.savedClean)).toHaveLength(1);
  expect((byTestId("company-tell-add-decline") as HTMLTextAreaElement).value).toBe("");
  expect(container.querySelector("[data-testid='company-tell-editing-decline']")).toBeNull();
  await act(async () => {
    await router.navigate("/company");
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/company");
  vi.restoreAllMocks();
});
