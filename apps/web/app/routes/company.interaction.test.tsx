// @vitest-environment jsdom
import type { CompanyFact, CompanyImportReview, CompanyLink } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { CompanyImportTrayView } from "../company-import.server";
import { ENTRY_CLASSES } from "../components/entry-list-parts";
import "../components/kept-read.test-helper";
import { endPressedHandWatch } from "../components/ui/answer-leave-focus";
import { CHIP_SEAT_CLASS } from "../components/ui/chip-remove-focus";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaCompany from "../locales/ja/company.json";
import jaOrg from "../locales/ja/org.json";
import { inputByTestId, setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/company";
import CompanyPage, { clientAction } from "./company";
import { clearLastSend } from "../lib/transport-failure";
import { unpressable } from "../testing/unpressable";
import {
  readBeforeOverlayOpenFocus,
  settleReturnedFocus,
} from "../components/ui/overlay-open-focus.test-helper";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const emptyTray: CompanyImportTrayView = {
  sources: [],
  review: null,
  hasPending: false,
  storageConfigured: false,
};

const LINK_ENTRY_KEY = "link:https://example.com/blog";

/** The `/api/companies` aggregate rows the name typeahead settles on. */
const AGGREGATE_HITS = [{ display: "Hoge Inc." }];

/** One pending link draft — the add-link prefill scenario (AC1). */
const linkDraftReview: CompanyImportReview = {
  news: [
    {
      kind: "link",
      entryKey: LINK_ENTRY_KEY,
      label: "Blog",
      url: "https://example.com/blog",
      sourceId: "11111111-1111-4111-8111-111111111111",
      sourceLabel: "Company website",
    },
  ],
  conflicts: [],
  duplicates: [],
  summary: { drafts: 1, conflicts: 0 },
};

type LoaderData = Route.ComponentProps["loaderData"];

function loaderData(overrides: Partial<Record<string, unknown>> = {}): LoaderData {
  return {
    metaTitle: "Company — matchwire",
    orgName: "Aoba Instruments Ltd.",
    isAdmin: true,
    profileExists: false,
    version: 3,
    intro: null as string | null,
    facts: [] as CompanyFact[],
    links: [] as CompanyLink[],
    knownNames: [] as Array<{ id: string; name: string }>,
    importTray: emptyTray,
    defaultsRowCount: 0,
    ...overrides,
  } as unknown as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
/** What the mock loader answers on the NEXT (re)validation — tests move it to play another tab's save. */
let nextLoaderOverrides: Partial<Record<string, unknown>>;
/** How many times the mock loader ran — a 4xx action must not revalidate it. */
let loaderRuns = 0;
/** A response that never arrives: the line drops before the server's verdict (D-248). */
const CUT = Symbol("cut");
/** Holds the next reread until a test lets it through: over a network it lands after the answer's beat. */
let rereadGate: Promise<unknown> | null = null;

function Host() {
  const data_ = useLoaderData() as LoaderData;
  return <CompanyPage {...({ loaderData: data_ } as unknown as Route.ComponentProps)} />;
}

/** A response the test resolves later, holding the fetcher in flight. */
function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function mount(overrides: Partial<Record<string, unknown>> = {}): Promise<void> {
  received = [];
  responses = [];
  nextLoaderOverrides = overrides;
  router = createMemoryRouter(
    [
      {
        path: "/company",
        loader: async (): Promise<LoaderData> => {
          loaderRuns += 1;
          const page = loaderData(nextLoaderOverrides);
          if (rereadGate !== null) await rereadGate;
          return page;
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
              return next ?? { ok: true, intent: "rename" };
            },
          } as unknown as Parameters<typeof clientAction>[0]),
        HydrateFallback: () => null,
        Component: Host,
      },
      { path: "/api/companies", loader: () => ({ hits: AGGREGATE_HITS }) },
      { path: "/company/tell", Component: () => <p data-testid="tell-landing">tell</p> },
    ],
    { initialEntries: ["/company"] },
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
  // A pressed hand whose card stayed is still watched: the unmount is not its answer.
  endPressedHandWatch();
  // A send a test left cut off belongs to that test's page alone.
  clearLastSend();
  act(() => {
    root.unmount();
  });
  container.remove();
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

async function submitForm(formTestId: string): Promise<void> {
  const button = byTestId(formTestId).querySelector<HTMLButtonElement>("button[type='submit']");
  if (button === null) throw new Error(`${formTestId} submit button missing`);
  await act(async () => {
    button.click();
  });
}

function toasts(text: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

/** React controlled textareas need the native value setter plus an input event. */
async function setTextareaValue(testId: string, value: string): Promise<void> {
  const textarea = container.querySelector<HTMLTextAreaElement>(`[data-testid='${testId}']`);
  if (textarea === null) throw new Error(`${testId} textarea missing`);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Real-timer wait (300ms debounce) until the listbox contains the text. */
async function settleListbox(listboxTestId: string, text: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (
    container
      .querySelector<HTMLElement>(`[data-testid='${listboxTestId}']`)
      ?.textContent?.includes(text) !== true
  ) {
    if (Date.now() > deadline) throw new Error(`listbox never showed ${text}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

it("suggests aggregated company names for initial rename and submits the chosen spelling (AC1/AC3)", async () => {
  await mount();

  await setInputValue(inputByTestId(container, "company-name-input"), "hoge");
  await settleListbox("company-name-listbox", "Hoge Inc.");
  // Single-value field: no create row rides the aggregate's hits.
  expect(container.querySelector("[data-testid='company-name-create']")).toBeNull();

  await act(async () => {
    byTestId("company-name-option-0").click();
  });
  expect(inputByTestId(container, "company-name-input").value).toBe("Hoge Inc.");

  responses.push({ ok: true, intent: "rename" });
  await click("company-name-submit");
  await flush();
  // The picked spelling rides the hidden `name` field onto the rename intent.
  expect(received[0]).toEqual({ intent: "rename", name: "Hoge Inc." });
});

it("submits rename and save-intro without navigation, toasts once and closes only the saved form (AC1)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  // rename — the shipped `org:profile.renamed` copy, no navigation.
  await setInputValue(inputByTestId(container, "company-name-input"), "Aoba Instruments Holdings");
  responses.push({ ok: true, intent: "rename" });
  await click("company-name-submit");
  await flush();
  expect(received[0]).toEqual({ intent: "rename", name: "Aoba Instruments Holdings" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(toasts(jaOrg.profile.renamed)).toHaveLength(1);

  // save-intro — the open editor closes only on ITS success. Both verbs end in
  // the same completion sentence (D-152, D-164) under different dedupe keys,
  // so the intro's toast is counted as the one that JOINS whatever is live.
  const toastsBeforeIntro = toasts(jaCompany.intro.savedNote).length;
  await click("company-intro-edit");
  await setTextareaValue("md-editor-textarea", "## About us\nWe build instrumentation SaaS.");
  responses.push({ ok: true, intent: "save-intro" });
  await click("company-intro-save");
  await flush();
  expect(received[1]).toEqual({
    intent: "save-intro",
    expectedVersion: "3",
    openedIntro: "",
    intro: "## About us\nWe build instrumentation SaaS.",
  });
  expect(toasts(jaCompany.intro.savedNote)).toHaveLength(toastsBeforeIntro + 1);
  expect(container.querySelector("[data-testid='md-editor-textarea']")).toBeNull();
  expect(router.state.location.key).toBe(locationKey);
});

function expectAddFactFormOpen() {
  expect(
    container.querySelectorAll("[data-testid='company-add-fact-form'] input:not([type='hidden'])"),
  ).toHaveLength(2);
  expect(byTestId("company-add-fact-form").parentElement?.className).toBe(
    `${ENTRY_CLASSES} mt-3.5`,
  );
  expect(container.querySelector("[data-testid='company-fact-add']")).toBeNull();
}

function expectFactEditorReplacesRow() {
  const editingBox = byTestId("company-fact-row");
  expect(editingBox.className).toBe(`${ENTRY_CLASSES} ${CHIP_SEAT_CLASS}`);
  expect(editingBox.querySelector("[data-testid='company-update-fact-form']")).not.toBeNull();
  expect(editingBox.querySelector("[data-testid='company-fact-edit']")).toBeNull();
  expect(editingBox.querySelector("[data-testid='company-fact-delete']")).toBeNull();
}

function expectFactAdded() {
  expect(received[0]).toEqual({
    intent: "add-fact",
    expectedVersion: "3",
    label: "Office",
    value: "Sendai",
  });
  expect(toasts(jaCompany.facts.addedNote)).toHaveLength(1);
  expect(container.querySelector("[data-testid='company-add-fact-form']")).toBeNull();
  expect(container.querySelector("[data-testid='company-fact-add']")).not.toBeNull();
}

function expectFactSaved() {
  expect(received[1]).toMatchObject({ intent: "update-fact", index: "0", expectedVersion: "3" });
  expect(toasts(jaCompany.facts.savedNote)).toHaveLength(1);
  expect(container.querySelector("[data-testid='company-update-fact-form']")).toBeNull();
  const settledBox = byTestId("company-fact-row");
  expect(settledBox.textContent).toContain("Headcount");
  expect(settledBox.querySelector("[data-testid='company-fact-edit']")).not.toBeNull();
  expect(settledBox.querySelector("[data-testid='company-fact-delete']")).not.toBeNull();
}

it("toasts for all four fact and link actions and clears imported defaults on link addition (AC1)", async () => {
  await mount({
    facts: [{ label: "Headcount", value: "40 people" }],
    links: [{ label: "Careers site", url: "https://example.com/jobs" }],
    importTray: { ...emptyTray, review: linkDraftReview },
  });

  // add-fact opens inside an entry frame (D-159) while the add button
  // withdraws, saves, closes; the verb toast confirms. The mounted form is
  // label + value only — no source field (D-156).
  await click("company-fact-add");
  expectAddFactFormOpen();
  await setInputValue(inputByTestId(container, "company-fact-label"), "Office");
  await setInputValue(inputByTestId(container, "company-fact-value"), "Sendai");
  responses.push({ ok: true, intent: "add-fact" });
  await submitForm("company-add-fact-form");
  await flush();
  expectFactAdded();

  // update-fact rides the same rail with its own copy. The editor replaces the
  // row and the verbs inside the same box; saving brings them back.
  await click("company-fact-edit");
  expectFactEditorReplacesRow();
  responses.push({ ok: true, intent: "update-fact" });
  await submitForm("company-update-fact-form");
  await flush();
  expectFactSaved();

  // Editing the link draft prefills the add form's one URL field (there is no
  // name field to carry the draft's label); saving clears the prefill.
  await click(`import-edit-${LINK_ENTRY_KEY}`);
  expect(container.querySelector("[data-testid='company-link-label']")).toBeNull();
  expect(inputByTestId(container, "company-link-url").value).toBe("https://example.com/blog");
  responses.push({ ok: true, intent: "add-link" });
  await click("company-link-add");
  await flush();
  expect(received[2]).toMatchObject({
    intent: "add-link",
    expectedVersion: "3",
    url: "https://example.com/blog",
    importSourceId: "11111111-1111-4111-8111-111111111111",
    importEntryKey: LINK_ENTRY_KEY,
  });
  expect(toasts(jaCompany.links.addedNote)).toHaveLength(1);
  expect(inputByTestId(container, "company-link-url").value).toBe("");

  // delete-link confirms with its own copy on the same rail.
  responses.push({ ok: true, intent: "delete-link" });
  await click("company-link-delete");
  await flush();
  expect(received[3]).toEqual({ intent: "delete-link", index: "0", expectedVersion: "3" });
  expect(toasts(jaCompany.links.deletedNote)).toHaveLength(1);

  // A plain add (no prefill) posts only the URL — no label rides along. The
  // field then remounts on the list's length (blank after the loader
  // revalidates), which this mocked action cannot show; the browser walk does.
  await setInputValue(inputByTestId(container, "company-link-url"), "https://example.com/careers");
  responses.push({ ok: true, intent: "add-link" });
  await click("company-link-add");
  await flush();
  expect(received[4]).toEqual({
    intent: "add-link",
    expectedVersion: "3",
    url: "https://example.com/careers",
  });
  expect(router.state.navigation.state).toBe("idle");
});

it("keeps the add fact label with zero facts and restores the button on cancel (D-159)", async () => {
  await mount();
  expect(byTestId("company-fact-add").textContent).toBe(jaCompany.facts.add);

  await click("company-fact-add");
  const form = byTestId("company-add-fact-form");
  const cancel = Array.from(form.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent === jaCompany.form.cancel,
  );
  if (cancel === undefined) throw new Error("cancel button missing");
  await act(async () => {
    cancel.click();
  });
  expect(container.querySelector("[data-testid='company-add-fact-form']")).toBeNull();
  expect(byTestId("company-fact-add").textContent).toBe(jaCompany.facts.add);
  expect(received).toHaveLength(0);
});

it("shows typed 400 messages in the section banner without toasting or closing (AC2)", async () => {
  await mount({ facts: [{ label: "Headcount", value: "40 people" }] });

  await click("company-fact-edit");
  responses.push(
    data({ intent: "update-fact", error: "This row was already deleted." }, { status: 400 }),
  );
  await submitForm("company-update-fact-form");
  await flush();

  expect(byTestId("company-facts-error").textContent).toBe("This row was already deleted.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // The refused editor stays open; unrelated sections carry no banner.
  expect(container.querySelector("[data-testid='company-update-fact-form']")).not.toBeNull();
  expect(container.querySelector("[data-testid='company-name-error']")).toBeNull();
});

it("submits only once despite repeated clicks while pending (AC2)", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  await setInputValue(inputByTestId(container, "company-name-input"), "Aoba Instruments Ltd.");
  // The second press of the same tick reaches the form before the button
  // closes: the rail ignores the form it is sending, it does not queue it.
  await act(async () => {
    byTestId("company-name-submit").click();
    byTestId("company-name-submit").click();
  });
  // Further submissions are ignored, never aborted; one server arrival.
  await click("company-name-submit");
  expect(received).toHaveLength(1);

  pending.resolve({ ok: true, intent: "rename" });
  await flush();
  expect(received).toHaveLength(1);
  expect(toasts(jaOrg.profile.renamed)).toHaveLength(1);
});

it("toasts for known name additions and removals and shows typed 400 in the section banner", async () => {
  await mount({ knownNames: [{ id: "kn-1", name: "Aoba Instruments" }] });
  expect(byTestId("company-known-name-row").textContent).toContain("Aoba Instruments");

  // add-known-name rides the in-page rail with its own toast copy.
  await setInputValue(inputByTestId(container, "company-known-name-input"), "Aoba Instruments");
  responses.push({ ok: true, intent: "add-known-name" });
  await click("company-known-name-add");
  await flush();
  expect(received[0]).toEqual({ intent: "add-known-name", name: "Aoba Instruments" });
  expect(toasts(jaCompany.knownNames.addedNote)).toHaveLength(1);

  // remove-known-name posts the row id and confirms with its own copy.
  responses.push({ ok: true, intent: "remove-known-name" });
  await click("company-known-name-delete");
  await flush();
  expect(received[1]).toEqual({ intent: "remove-known-name", knownNameId: "kn-1" });
  expect(toasts(jaCompany.knownNames.removedNote)).toHaveLength(1);

  // A typed 400 (the cap) lands in THIS section's banner, no toast for it.
  responses.push(
    data({ intent: "add-known-name", error: "You can register up to 10 names." }, { status: 400 }),
  );
  await click("company-known-name-add");
  await flush();
  expect(byTestId("company-known-names-error").textContent).toBe(
    "You can register up to 10 names.",
  );
  expect(container.querySelector("[data-testid='company-links-error']")).toBeNull();
});

it("keeps input and announces neutral outcomes without an added toast for unchanged aliases", async () => {
  await mount({ knownNames: [{ id: "kn-1", name: "Aoba Instruments" }] });

  // The official name itself: nothing to add, and the field keeps what was typed.
  await setInputValue(
    inputByTestId(container, "company-known-name-input"),
    "Aoba Instruments Ltd.",
  );
  responses.push({ ok: true, intent: "add-known-name", outcome: "official" });
  await click("company-known-name-add");
  await flush();
  expect(toasts(jaCompany.knownNames.officialNote)).toHaveLength(1);
  expect(toasts(jaCompany.knownNames.addedNote)).toHaveLength(0);
  expect(toasts(jaCompany.knownNames.officialNote)[0]?.dataset.variant).toBe("default");
  expect(inputByTestId(container, "company-known-name-input").value).toBe("Aoba Instruments Ltd.");

  // Already declared: the same quiet face, same dedupe key (the first toast is replaced, not stacked).
  await setInputValue(inputByTestId(container, "company-known-name-input"), "Aoba Instruments");
  responses.push({ ok: true, intent: "add-known-name", outcome: "already" });
  await click("company-known-name-add");
  await flush();
  expect(toasts(jaCompany.knownNames.alreadyNote)).toHaveLength(1);
  expect(toasts(jaCompany.knownNames.officialNote)).toHaveLength(0);
  expect(toasts(jaCompany.knownNames.addedNote)).toHaveLength(0);
  expect(toasts(jaCompany.knownNames.alreadyNote)[0]?.dataset.variant).toBe("default");
  expect(inputByTestId(container, "company-known-name-input").value).toBe("Aoba Instruments");
  expect(received).toEqual([
    { intent: "add-known-name", name: "Aoba Instruments Ltd." },
    { intent: "add-known-name", name: "Aoba Instruments" },
  ]);
});

it("preserves the deleteFetcher undo toast alongside fact actions (AC2)", async () => {
  await mount({ facts: [{ label: "Headcount", value: "40 people" }] });

  responses.push({
    ok: true,
    intent: "delete-fact",
    deleted: { label: "Headcount", value: "40 people" },
    index: 0,
  });
  await click("company-fact-delete");
  await flush();

  // The undo rail's own toast (label-carrying, with the undo action) fires;
  // the page rail adds nothing for delete-fact.
  const undoToasts = toasts("「Headcount」を削除しました");
  expect(undoToasts).toHaveLength(1);
  expect(undoToasts[0]?.textContent).toContain("取り消す");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(1);
  expect(received[0]).toEqual({ intent: "delete-fact", index: "0", expectedVersion: "3" });

  // Undo carries the version the page holds when it is pressed (the mock
  // loader did not move, so still 3), not a value frozen at delete time.
  const undo = undoToasts[0]?.querySelector<HTMLButtonElement>("button");
  if (undo == null) throw new Error("undo action missing");
  responses.push({ ok: true, intent: "restore-fact" });
  await act(async () => {
    undo.click();
  });
  await flush();
  expect(received[1]).toEqual({
    intent: "restore-fact",
    label: "Headcount",
    value: "40 people",
    index: "0",
    expectedVersion: "3",
  });
});

it("keeps rejected content and version after 409 until another section saves successfully", async () => {
  await mount({ intro: "About our company", profileExists: true });
  const loaderRunsBefore = loaderRuns;
  await click("company-intro-edit");
  const hidden = (): HTMLInputElement | null =>
    container.querySelector<HTMLInputElement>("form input[name='expectedVersion'][value]");
  const introHidden = (): string | undefined =>
    byTestId("md-editor-textarea")
      .closest("form")
      ?.querySelector<HTMLInputElement>("input[name='expectedVersion']")?.value;
  expect(introHidden()).toBe("3");
  expect(hidden()).not.toBeNull();
  await setTextareaValue("md-editor-textarea", "About our company. Sentence B.");

  // Another tab saved first: the server answers 409. The router revalidates
  // nothing after a 4xx action, so the page keeps the version it was refused
  // on — a repeat press cannot claim a newer one.
  const conflictCopy = "Company information changed elsewhere. Reload the page and try again.";
  responses.push(data({ intent: "save-intro", error: conflictCopy }, { status: 409 }));
  await click("company-intro-save");
  await flush();
  expect(received[0]).toEqual({
    intent: "save-intro",
    expectedVersion: "3",
    openedIntro: "About our company",
    intro: "About our company. Sentence B.",
  });
  expect(loaderRuns).toBe(loaderRunsBefore);
  expect(byTestId("company-intro-error").textContent).toBe(conflictCopy);
  expect(byTestId("company-intro-error").getAttribute("role")).toBe("alert");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect((byTestId("md-editor-textarea") as HTMLTextAreaElement).value).toBe(
    "About our company. Sentence B.",
  );
  expect(introHidden()).toBe("3");

  responses.push(data({ intent: "save-intro", error: conflictCopy }, { status: 409 }));
  await click("company-intro-save");
  await flush();
  expect(received[1]).toMatchObject({ intent: "save-intro", expectedVersion: "3" });
  expect(loaderRuns).toBe(loaderRunsBefore);

  // This tab's own save in another section (a link) succeeds: the loader
  // revalidates to the moved version and the still-open editor follows it,
  // keeping B's text — the person's own edits never trip the lock.
  nextLoaderOverrides = { intro: "About our company", profileExists: true, version: 4 };
  await setInputValue(inputByTestId(container, "company-link-url"), "https://example.com/careers");
  responses.push({ ok: true, intent: "add-link" });
  await click("company-link-add");
  await flush();
  expect(received[2]).toEqual({
    intent: "add-link",
    expectedVersion: "3",
    url: "https://example.com/careers",
  });
  expect(loaderRuns).toBe(loaderRunsBefore + 1);
  expect(introHidden()).toBe("4");
  expect((byTestId("md-editor-textarea") as HTMLTextAreaElement).value).toBe(
    "About our company. Sentence B.",
  );
  responses.push({ ok: true, intent: "save-intro" });
  await click("company-intro-save");
  await flush();
  expect(received[3]).toMatchObject({ intent: "save-intro", expectedVersion: "4" });
});

it("preserves initial intro and fact content through version updates until reopened", async () => {
  const fact = { label: "Employees", value: "40 people" };
  await mount({ intro: "Initial text", facts: [fact], profileExists: true });
  const hiddenOf = (formTestId: string, name: string): string | undefined =>
    byTestId(formTestId).querySelector<HTMLInputElement>(`input[type='hidden'][name='${name}']`)
      ?.value;
  /** Another place wrote, and this page read again without a reload. */
  const reread = async (overrides: Partial<Record<string, unknown>>): Promise<void> => {
    nextLoaderOverrides = { profileExists: true, ...overrides };
    await act(async () => {
      await router.revalidate();
    });
    await flush();
  };

  await click("company-intro-edit");
  expect(hiddenOf("company-intro-form", "openedIntro")).toBe("Initial text");
  await setTextareaValue("md-editor-textarea", "Sentence B.");
  await reread({ intro: "Sentence A.", facts: [fact], version: 4 });
  expect(hiddenOf("company-intro-form", "openedIntro")).toBe("Initial text");
  expect(hiddenOf("company-intro-form", "expectedVersion")).toBe("4");
  expect((byTestId("md-editor-textarea") as HTMLTextAreaElement).value).toBe("Sentence B.");
  responses.push(data({ intent: "save-intro", error: CONFLICT_COPY }, { status: 409 }));
  await click("company-intro-save");
  await flush();
  expect(received[0]).toEqual({
    intent: "save-intro",
    expectedVersion: "4",
    openedIntro: "Initial text",
    intro: "Sentence B.",
  });
  await act(async () => introCancel().click());
  await click("company-intro-edit");
  expect(hiddenOf("company-intro-form", "openedIntro")).toBe("Sentence A.");
  await act(async () => introCancel().click());

  const factCancel = (): HTMLButtonElement => {
    const cancel = Array.from(
      byTestId("company-update-fact-form").querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.textContent === jaCompany.form.cancel);
    if (cancel === undefined) throw new Error("fact cancel missing");
    return cancel;
  };
  await click("company-fact-edit");
  expect(hiddenOf("company-update-fact-form", "openedLabel")).toBe("Employees");
  expect(hiddenOf("company-update-fact-form", "openedValue")).toBe("40 people");
  await setInputValue(inputByTestId(container, "company-fact-value"), "45 people");
  await reread({
    intro: "Sentence A.",
    facts: [{ label: "Employees", value: "55 people" }],
    version: 5,
  });
  expect(hiddenOf("company-update-fact-form", "openedLabel")).toBe("Employees");
  expect(hiddenOf("company-update-fact-form", "openedValue")).toBe("40 people");
  expect(hiddenOf("company-update-fact-form", "expectedVersion")).toBe("5");
  expect(inputByTestId(container, "company-fact-value").value).toBe("45 people");
  responses.push(data({ intent: "update-fact", error: CONFLICT_COPY }, { status: 409 }));
  await submitForm("company-update-fact-form");
  await flush();
  expect(received[1]).toEqual({
    intent: "update-fact",
    expectedVersion: "5",
    index: "0",
    openedLabel: "Employees",
    openedValue: "40 people",
    label: "Employees",
    value: "45 people",
  });
  expect(byTestId("company-facts-error").textContent).toBe(CONFLICT_COPY);
  await act(async () => factCancel().click());
  await click("company-fact-edit");
  expect(hiddenOf("company-update-fact-form", "openedValue")).toBe("55 people");

  // The form that adds a fact replaces nothing, and carries nothing it opened on.
  await act(async () => factCancel().click());
  await click("company-fact-add");
  expect(byTestId("company-add-fact-form").querySelectorAll("input[name^='opened']")).toHaveLength(
    0,
  );
});

it("submits one company introduction rewrite and allows undoing the replacement", async () => {
  await mount({ intro: "About our company" });
  await click("company-intro-edit");
  const textarea = (): HTMLTextAreaElement => byTestId("md-editor-textarea") as HTMLTextAreaElement;
  expect(textarea().value).toBe("About our company");

  const held = deferred();
  responses.push(held.promise);
  await click("company-intro-rewrite-beautify");
  // In flight: the pill is busy and a second press sends nothing.
  expect(byTestId("company-intro-rewrite-beautify").getAttribute("aria-busy")).toBe("true");
  await click("company-intro-rewrite-beautify");
  await act(async () => {
    held.resolve({ ok: true, text: "Let us introduce our company." });
  });
  await flush();

  expect(received).toEqual([
    {
      _action: "rewrite-field",
      kind: "beautify",
      field: "company.intro",
      text: "About our company",
    },
  ]);
  expect(textarea().value).toBe("Let us introduce our company.");
  expect(toasts("文章を整えました")).toHaveLength(1);

  // Undo restores the submitted text; nothing was saved on the way.
  const undo = toasts("文章を整えました")[0]?.querySelector<HTMLButtonElement>("button");
  if (undo == null) throw new Error("undo action missing");
  await act(async () => {
    undo.click();
  });
  expect(textarea().value).toBe("About our company");
  expect(received).toHaveLength(1);
});

it("keeps rewriting available in preview and shows the updated text", async () => {
  await mount({ intro: "About our company" });
  await click("company-intro-edit");
  const previewTab = Array.from(container.querySelectorAll<HTMLElement>("[role='tab']")).find(
    (tab) => tab.textContent === "プレビュー",
  );
  if (previewTab === undefined) throw new Error("preview tab missing");
  await act(async () => {
    previewTab.click();
  });
  expect(byTestId("md-editor-preview").textContent).toContain("About our company");
  const pill = byTestId("company-intro-rewrite-beautify") as HTMLButtonElement;
  expect(unpressable(pill)).toBe(false);
  // The pill sits outside the tablist, after it in the same row.
  expect(pill.closest("[role='tablist']")).toBeNull();

  responses.push({ ok: true, text: "Let us introduce our company." });
  await click("company-intro-rewrite-beautify");
  await flush();
  expect(received).toEqual([
    {
      _action: "rewrite-field",
      kind: "beautify",
      field: "company.intro",
      text: "About our company",
    },
  ]);
  expect(byTestId("md-editor-preview").textContent).toContain("Let us introduce our company.");
  expect(byTestId("company-intro-rewrite-beautify")).toBeTruthy();
});

const LEAVE_CONFIRM = "保存していない変更があります。このページを離れますか？";

/** The open intro editor's “Cancel” (its cancel carries no testid). */
function introCancel(): HTMLButtonElement {
  const cancel = Array.from(
    byTestId("company-intro-section").querySelectorAll<HTMLButtonElement>("button"),
  ).find((button) => button.textContent === jaCompany.form.cancel);
  if (cancel === undefined) throw new Error("intro cancel missing");
  return cancel;
}

it("AC9: marks introduction edits, warns on navigation and switching, preserves canceled switches and clears on save", async () => {
  await mount({ intro: "About our company." });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  expect(byTestId("company-intro-status").textContent).not.toBe("編集中");

  await click("company-intro-edit");
  await setTextareaValue("md-editor-textarea", "About our company. We build instrumentation SaaS.");
  expect(byTestId("company-intro-status").textContent).toBe("編集中");
  await act(async () => {
    await router.navigate("/company/tell");
  });
  expect(confirm).toHaveBeenCalledWith(LEAVE_CONFIRM);
  expect(router.state.location.pathname).toBe("/company");

  // Opening the add-fact editor over the unsaved intro asks; cancel keeps the intro open with its text.
  await click("company-fact-add");
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(container.querySelector("[data-testid='company-add-fact-form']")).toBeNull();
  expect((byTestId("md-editor-textarea") as HTMLTextAreaElement).value).toBe(
    "About our company. We build instrumentation SaaS.",
  );

  // Cancel closes without a question and clears the mark.
  await act(async () => introCancel().click());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(container.querySelector("[data-testid='md-editor-textarea']")).toBeNull();
  expect(byTestId("company-intro-status").textContent).not.toBe("編集中");

  // A saved intro closes the editor and the mark; the next navigation passes.
  await click("company-intro-edit");
  await setTextareaValue("md-editor-textarea", "About our company. We build instrumentation SaaS.");
  expect(byTestId("company-intro-status").textContent).toBe("編集中");
  responses.push({ ok: true, intent: "save-intro" });
  await click("company-intro-save");
  await flush();
  expect(toasts(jaCompany.intro.savedNote)).toHaveLength(1);
  expect(byTestId("company-intro-status").textContent).not.toBe("編集中");
  await act(async () => {
    await router.navigate("/company/tell");
  });
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(router.state.location.pathname).toBe("/company/tell");
  vi.restoreAllMocks();
});

it("AC9: marks fact edits and switches facts only after confirmation", async () => {
  await mount({
    facts: [
      { label: "Headcount", value: "40 people" },
      { label: "Office", value: "Sendai" },
    ],
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const edits = () =>
    container.querySelectorAll<HTMLButtonElement>("[data-testid='company-fact-edit']");
  await act(async () => edits()[0]?.click());
  const value = byTestId("company-fact-value") as HTMLInputElement;
  await setInputValue(value, "41 people");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");

  await act(async () => edits()[0]?.click());
  expect(confirm).toHaveBeenCalledWith(LEAVE_CONFIRM);
  expect((byTestId("company-fact-value") as HTMLInputElement).value).toBe("Sendai");
  expect(byTestId("company-facts-status").textContent).not.toBe("編集中");
  vi.restoreAllMocks();
});

it("AC11: disables the busy introduction save button and closes on completion", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);
  await click("company-intro-edit");
  await setTextareaValue("md-editor-textarea", "We build instrumentation SaaS.");
  await click("company-intro-save");
  const save = byTestId("company-intro-save") as HTMLButtonElement;
  expect(save.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(save)).toBe(true);

  await act(async () => pending.resolve({ ok: true, intent: "save-intro" }));
  await flush();
  expect(container.querySelector("[data-testid='company-intro-save']")).toBeNull();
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

it("focuses introduction text after opening and restores edit focus after cancel or save", async () => {
  await mount({ intro: "About our company." });
  await readBeforeOverlayOpenFocus(
    () => press(byTestId("company-intro-edit")),
    () => expect(document.activeElement).toBe(document.body),
  );
  await beat();
  // The “Write” and “Preview” tabs above the field are buttons: not counted.
  expect(document.activeElement).toBe(byTestId("md-editor-textarea"));

  await act(async () => introCancel().click());
  await beat();
  expect(document.activeElement).toBe(byTestId("company-intro-edit"));

  await press(byTestId("company-intro-edit"));
  await beat();
  await setTextareaValue("md-editor-textarea", "We build instrumentation SaaS.");
  responses.push({ ok: true, intent: "save-intro" });
  await click("company-intro-save");
  await flush();
  await beat();
  expect(document.activeElement).toBe(byTestId("company-intro-edit"));
});

it("focuses the fact field on add or edit and restores trigger focus after cancel or save", async () => {
  const facts = [
    { label: "Headcount", value: "40 people" },
    { label: "Office", value: "Sendai" },
  ];
  await mount({ facts });
  const rowEdit = (index: number): HTMLElement => {
    const door = container
      .querySelectorAll("[data-testid='company-fact-row']")
      [index]?.querySelector<HTMLElement>("[data-testid='company-fact-edit']");
    if (door === null || door === undefined) throw new Error(`fact ${index} edit missing`);
    return door;
  };

  await press(byTestId("company-fact-add"));
  await beat();
  expect(document.activeElement).toBe(byTestId("company-fact-label"));
  await act(async () =>
    byTestId("company-add-fact-form").querySelector<HTMLElement>("button[type='button']")?.click(),
  );
  await beat();
  expect(document.activeElement).toBe(byTestId("company-fact-add"));

  // The second row's “Edit” shares its name with the first row's.
  await press(rowEdit(1));
  await beat();
  expect(document.activeElement).toBe(byTestId("company-fact-label"));
  expect((document.activeElement as HTMLInputElement).value).toBe("Office");
  await act(async () =>
    byTestId("company-update-fact-form")
      .querySelector<HTMLElement>("button[type='button']")
      ?.click(),
  );
  await beat();
  expect(document.activeElement).toBe(rowEdit(1));

  await press(rowEdit(1));
  await beat();
  responses.push({ ok: true, intent: "update-fact" });
  await submitForm("company-update-fact-form");
  await flush();
  await beat();
  expect(document.activeElement).toBe(rowEdit(1));
});

const SOURCE_ID = "11111111-1111-4111-8111-111111111111";
const draftSource = { sourceId: SOURCE_ID, sourceLabel: "Company website" };
const factDraft = (label: string) => ({
  kind: "fact" as const,
  entryKey: `fact:${label}`,
  label,
  value: `${label} value`,
  ...draftSource,
});
const linkDraft = (label: string) => ({
  kind: "link" as const,
  entryKey: `link:${label}`,
  label,
  url: `https://example.com/${label}`,
  ...draftSource,
});
/** Two fact drafts, one conflict, two link drafts and the intro's draft. */
const walkedReview: CompanyImportReview = {
  news: [
    { kind: "intro", entryKey: "intro", text: "An instrumentation company.", ...draftSource },
    factDraft("Founded"),
    factDraft("Office"),
    linkDraft("blog"),
    linkDraft("news"),
  ],
  conflicts: [
    {
      entryKey: "conflict:Employees",
      index: 0,
      label: "Employees",
      currentValue: "40 people",
      draftValue: "55 people",
      ...draftSource,
    },
  ],
  duplicates: [],
  summary: { drafts: 5, conflicts: 1 },
};
const trayOf = (review: CompanyImportReview | null) => ({
  importTray: { ...emptyTray, review },
});
const without = (...entryKeys: string[]): CompanyImportReview => ({
  ...walkedReview,
  news: walkedReview.news.filter((entry) => !entryKeys.includes(entry.entryKey)),
  conflicts: walkedReview.conflicts.filter((entry) => !entryKeys.includes(entry.entryKey)),
});

/** `aria-busy` with `aria-disabled` and no native `disabled`: the hand spins and keeps the focus. */
function spins(testId: string): boolean {
  const hand = byTestId(testId) as HTMLButtonElement;
  return hand.getAttribute("aria-busy") === "true" && unpressable(hand) && !hand.disabled;
}

it("marks only the active import, conflict or batch action busy and restores all controls after either outcome", async () => {
  await mount(trayOf(walkedReview));
  const hands = [
    "import-apply-fact:Founded",
    "import-edit-fact:Founded",
    "import-dismiss-fact:Founded",
    "import-edit-intro",
    "import-apply-link:blog",
    "company-conflict-confirm-conflict:Employees",
    "company-fact-apply-all",
  ];
  const refusal = data({ error: "A newer version exists" }, { status: 409 });
  for (const answer of [refusal, { ok: true }]) {
    for (const pressed of hands) {
      const pending = deferred();
      responses.push(pending.promise);
      await press(byTestId(pressed));
      expect(spins(pressed)).toBe(true);
      expect(document.activeElement).toBe(byTestId(pressed));
      for (const other of [...hands, "import-dismiss-link:news"]) {
        if (other === pressed) continue;
        expect(spins(other)).toBe(false);
        expect((byTestId(other) as HTMLButtonElement).disabled).toBe(true);
      }
      await act(async () => pending.resolve(answer));
      await flush();
      // An accepted “Edit & apply” opens the editor where its card stood.
      if (pressed === "import-edit-intro" && answer !== refusal) {
        const cancel = [...byTestId("company-intro-form").querySelectorAll("button")].find(
          (button) => button.textContent === "やめる",
        );
        await act(async () => cancel?.click());
      }
      for (const hand of hands) expect(unpressable(byTestId(hand))).toBe(false);
    }
  }
});

it("moves focus to remaining drafts or their section after a draft or link disappears", async () => {
  await mount(trayOf(walkedReview));
  const answered = async (hand: string, left: CompanyImportReview): Promise<void> => {
    nextLoaderOverrides = trayOf(left);
    responses.push({ ok: true });
    await press(byTestId(hand));
    await flush();
    await beat();
  };

  await answered("import-apply-fact:Founded", without("fact:Founded"));
  const drafts = byTestId("company-fact-drafts");
  expect(document.activeElement).toBe(drafts);
  expect(drafts.getAttribute("role")).toBe("group");
  expect(drafts.getAttribute("aria-label")).toBe("取込の確認");
  expect(drafts.tabIndex).toBe(-1);

  await answered(
    "company-conflict-confirm-conflict:Employees",
    without("fact:Founded", "conflict:Employees"),
  );
  expect(document.activeElement).toBe(byTestId("company-fact-drafts"));

  await answered(
    "import-dismiss-fact:Office",
    without("fact:Founded", "conflict:Employees", "fact:Office"),
  );
  const facts = byTestId("company-facts-section");
  expect(container.querySelector("[data-testid='company-fact-drafts']")).toBeNull();
  expect(document.activeElement).toBe(facts);
  expect(facts.getAttribute("role")).toBe("group");
  expect(facts.getAttribute("aria-label")).toBe("会社の事実");

  const linksLeft = without("fact:Founded", "conflict:Employees", "fact:Office", "link:blog");
  await answered("import-apply-link:blog", linksLeft);
  expect(document.activeElement).toBe(byTestId("company-link-drafts"));
  await answered("import-dismiss-link:news", { ...linksLeft, news: [walkedReview.news[0]!] });
  expect(document.activeElement).toBe(byTestId("company-links-section"));

  await answered("import-apply-intro", { ...linksLeft, news: [] });
  expect(document.activeElement).toBe(byTestId("company-intro-section"));
});

it("respects focus changes while applying drafts, otherwise focuses the first field and clears rejected state", async () => {
  await mount(trayOf(walkedReview));
  const answer = async (hand: string, movedTo: string | null, answered: unknown): Promise<void> => {
    const pending = deferred();
    responses.push(pending.promise);
    await press(byTestId(hand));
    if (movedTo !== null) byTestId(movedTo).focus();
    await act(async () => pending.resolve(answered));
    await flush();
    await beat();
  };

  // A plain door's form counts whoever holds the focus as it appears — opened
  // during the wait, and after a refused answer (which opens no form) alike.
  const plainDoorCountsAsItAppears = async (): Promise<void> => {
    byTestId("company-link-url").focus();
    await click("company-fact-add");
    await beat();
    expect(document.activeElement).toBe(byTestId("company-fact-label"));
    await act(async () =>
      byTestId("company-add-fact-form")
        .querySelector<HTMLElement>("button[type='button']")
        ?.click(),
    );
    await beat();
  };
  const refused = deferred();
  responses.push(refused.promise);
  await press(byTestId("import-edit-intro"));
  await plainDoorCountsAsItAppears();
  await act(async () =>
    refused.resolve(data({ error: "A newer version exists" }, { status: 409 })),
  );
  await flush();
  await beat();
  expect(container.querySelector("[data-testid='company-intro-form']")).toBeNull();
  await plainDoorCountsAsItAppears();

  // Moved during the wait, to a place that stays: the form opens and the focus stays put.
  nextLoaderOverrides = { ...trayOf(without("intro")), intro: "An instrumentation company." };
  await answer("import-edit-intro", "company-link-url", { ok: true });
  expect(byTestId("company-intro-form")).not.toBeNull();
  expect(document.activeElement).toBe(byTestId("company-link-url"));
  await act(async () => introCancel().click());
  await beat();

  // Did not move: the pressed hand left with its card, and the first field takes the focus.
  nextLoaderOverrides = {
    ...trayOf(without("intro", "fact:Founded")),
    intro: "An instrumentation company.",
    facts: [{ label: "Founded", value: "Founded value" }],
  };
  await answer("import-edit-fact:Founded", null, { ok: true });
  expect(document.activeElement).toBe(byTestId("company-fact-label"));
  expect((document.activeElement as HTMLInputElement).value).toBe("Founded");
});

it("applies drafts without replacing forms opened or edited while waiting", async () => {
  const review: CompanyImportReview = {
    ...walkedReview,
    news: [...walkedReview.news, factDraft("Capital"), factDraft("Representative")],
  };
  const left = (...entryKeys: string[]) =>
    trayOf({ ...review, news: review.news.filter((entry) => !entryKeys.includes(entry.entryKey)) });
  const facts = [{ label: "Employees", value: "40 people" }];
  await mount({ ...trayOf(review), facts });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const gone = (testId: string) =>
    expect(container.querySelector(`[data-testid='${testId}']`)).toBeNull();
  const label = () => inputByTestId(container, "company-fact-label");
  const cancelAddFact = () =>
    act(async () =>
      byTestId("company-add-fact-form")
        .querySelector<HTMLElement>("button[type='button']")
        ?.click(),
    );
  /** Press the draft's hand, do `meanwhile` while its answer is held, then let it through. */
  const answer = async (
    hand: string,
    applied: Partial<Record<string, unknown>>,
    meanwhile: () => Promise<void>,
  ): Promise<void> => {
    const pending = deferred();
    responses.push(pending.promise);
    await press(byTestId(hand));
    await meanwhile();
    nextLoaderOverrides = applied;
    await act(async () => pending.resolve({ ok: true }));
    await flush();
    await beat();
  };

  // Opened by a door during the wait and typed in: the form, its text and the
  // section's mark stay; the draft is applied and its own form does not open.
  const introApplied = { ...left("intro"), facts, intro: "An instrumentation company." };
  await answer("import-edit-intro", introApplied, async () => {
    await press(byTestId("company-fact-add"));
    await beat();
    await setInputValue(label(), "Draft");
  });
  expect(label().value).toBe("Draft");
  expect(document.activeElement).toBe(label());
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  gone("company-intro-form");
  gone("import-edit-intro");
  expect(byTestId("company-intro-section").textContent).toContain("An instrumentation company.");
  expect(confirm).not.toHaveBeenCalled();
  await cancelAddFact();
  await beat();

  // Opened by a door during the wait and left untouched: it stays all the same.
  const founded = [...facts, { label: "Founded", value: "Founded value" }];
  const foundedApplied = {
    ...left("intro", "fact:Founded"),
    facts: founded,
    intro: "An instrumentation company.",
  };
  await answer("import-edit-fact:Founded", foundedApplied, async () => {
    await press(byTestId("company-fact-add"));
    await beat();
  });
  expect(byTestId("company-add-fact-form")).not.toBeNull();
  gone("company-update-fact-form");
  gone("import-edit-fact:Founded");

  // Open since before the press, the question answered OK, then typed in
  // during the wait: the same form, kept.
  await setInputValue(label(), "Typed first");
  const based = [...founded, { label: "Office", value: "Office value" }];
  const basedApplied = {
    ...left("intro", "fact:Founded", "fact:Office"),
    facts: based,
    intro: "An instrumentation company.",
  };
  await answer("import-edit-fact:Office", basedApplied, async () => {
    await setInputValue(label(), "Typed first and continued");
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(label().value).toBe("Typed first and continued");
  gone("company-update-fact-form");
  gone("import-edit-fact:Office");

  // The same, left untouched after the OK: the person said they were leaving
  // it, and the draft's form takes its place as before.
  const capital = [...based, { label: "Capital", value: "Capital value" }];
  await answer(
    "import-edit-fact:Capital",
    {
      ...left("intro", "fact:Founded", "fact:Office", "fact:Capital"),
      facts: capital,
      intro: "An instrumentation company.",
    },
    async () => {},
  );
  expect(confirm).toHaveBeenCalledTimes(2);
  gone("company-add-fact-form");
  expect(byTestId("company-update-fact-form")).not.toBeNull();
  expect(label().value).toBe("Capital");
  expect(byTestId("company-facts-status").textContent).not.toBe("編集中");

  // Open and untouched at the press, then closed and opened again by the same
  // door during the wait: the place is the same, the editor is a new one.
  await press(byTestId("company-fact-add"));
  await beat();
  await answer(
    "import-edit-fact:Representative",
    {
      ...left("intro", "fact:Founded", "fact:Office", "fact:Capital", "fact:Representative"),
      facts: [...capital, { label: "Representative", value: "Representative value" }],
      intro: "An instrumentation company.",
    },
    async () => {
      await cancelAddFact();
      await beat();
      await press(byTestId("company-fact-add"));
      await beat();
    },
  );
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(label().value).toBe("");
  gone("company-update-fact-form");
  gone("import-edit-fact:Representative");
  vi.restoreAllMocks();
});

// Control the order by holding responses instead of waiting for a timer.
const CONFLICT_COPY = "Company information changed elsewhere. Reload the page and try again.";
const staffed = [{ label: "Employees", value: "40 people" }];
const gone = (testId: string) =>
  expect(container.querySelector(`[data-testid='${testId}']`)).toBeNull();
const saveOf = (formTestId: string): HTMLButtonElement => {
  const button = byTestId(formTestId).querySelector<HTMLButtonElement>("button[type='submit']");
  if (button === null) throw new Error(`${formTestId} submit button missing`);
  return button;
};
async function typeAndSaveFact(label: string, value: string): Promise<void> {
  await press(byTestId("company-fact-add"));
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-label"), label);
  await setInputValue(inputByTestId(container, "company-fact-value"), value);
  await submitForm("company-add-fact-form");
}
/** Hold the next answer; `pass` sets what the revalidation reads and lets it through. */
function hold(): {
  pass: (answer: unknown, page?: Partial<Record<string, unknown>>) => Promise<void>;
} {
  const pending = deferred();
  responses.push(pending.promise);
  return {
    pass: async (answer, page) => {
      if (page !== undefined) nextLoaderOverrides = page;
      await act(async () => pending.resolve(answer));
      await flush();
    },
  };
}

it("queues save during draft application and submits once with the refreshed version before restoring trigger focus", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });
  const apply = hold();
  await press(byTestId("import-edit-intro"));
  await typeAndSaveFact("Founded", "2020");

  // Only the draft's apply has left; the save waits in its in-flight face,
  // still unsaved.
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ intent: "apply-import-entries", expectedVersion: "3" });
  const save = saveOf("company-add-fact-form");
  expect(save.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(save)).toBe(true);
  expect(byTestId("company-facts-status").textContent).toBe("編集中");

  const saved = hold();
  const applied = {
    ...trayOf(without("intro")),
    facts: staffed,
    intro: "An instrumentation company.",
  };
  await apply.pass({ ok: true }, { ...applied, version: 4 });
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({
    intent: "add-fact",
    expectedVersion: "4",
    label: "Founded",
    value: "2020",
  });
  // The answer left the person's form alone (D-421) and opened none of its own.
  gone("company-intro-form");
  await saved.pass(
    { ok: true, intent: "add-fact" },
    { ...applied, facts: [...staffed, { label: "Founded", value: "2020" }], version: 5 },
  );
  await settleReturnedFocus();
  expect(received).toHaveLength(2);
  gone("company-add-fact-form");
  gone("company-facts-error");
  gone("company-import-op-error");
  expect(byTestId("company-facts-section").textContent).toContain("2020");
  expect(document.activeElement).toBe(byTestId("company-fact-add"));
});

it("queues direct application, deletion and undo until the preceding response supplies a new version", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });

  // A save in flight, then a draft's “Apply as is”: the hand spins and the
  // other hands close, as for a send; nothing leaves.
  const save = hold();
  await typeAndSaveFact("Founded", "2020");
  await press(byTestId("import-apply-intro"));
  expect(received).toHaveLength(1);
  expect(spins("import-apply-intro")).toBe(true);
  expect((byTestId("import-edit-intro") as HTMLButtonElement).disabled).toBe(true);
  const founded = [...staffed, { label: "Founded", value: "2020" }];
  const apply = hold();
  await save.pass(
    { ok: true, intent: "add-fact" },
    { ...trayOf(walkedReview), facts: founded, version: 4 },
  );
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({
    intent: "apply-import-entries",
    items: JSON.stringify([{ entryKey: "intro" }]),
    expectedVersion: "4",
  });
  expect(spins("import-apply-intro")).toBe(true);

  // That apply in flight, then a row's “Delete”.
  await act(async () => byTestId("company-fact-delete").click());
  expect(received).toHaveLength(2);
  const applied = { ...trayOf(without("intro")), intro: "An instrumentation company." };
  const removed = hold();
  await apply.pass({ ok: true }, { ...applied, facts: founded, version: 5 });
  expect(received).toHaveLength(3);
  expect(received[2]).toEqual({ intent: "delete-fact", index: "0", expectedVersion: "5" });
  await removed.pass(
    { ok: true, intent: "delete-fact", deleted: staffed[0], index: 0 },
    { ...applied, facts: [founded[1]], version: 6 },
  );

  // An apply in flight, then the toast's undo.
  const undo = toasts("「Employees」を削除しました")[0]?.querySelector<HTMLButtonElement>("button");
  if (undo == null) throw new Error("undo action missing");
  const second = hold();
  await press(byTestId("import-apply-fact:Office"));
  await act(async () => undo.click());
  expect(received).toHaveLength(4);
  responses.push({ ok: true, intent: "restore-fact" });
  await second.pass({ ok: true }, { ...applied, facts: [founded[1]], version: 7 });
  expect(received).toHaveLength(5);
  expect(received[4]).toEqual({
    intent: "restore-fact",
    label: "Employees",
    value: "40 people",
    index: "0",
    expectedVersion: "7",
  });
  gone("company-facts-error");
  gone("company-import-op-error");
});

it("queues one valid write, drops stale actions and reuses the original version after rejection", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });

  // “Cancel” during the wait: nothing is sent at the turn, and the turn is free.
  let apply = hold();
  await press(byTestId("import-apply-fact:Founded"));
  await typeAndSaveFact("Capital", "100 million yen");
  await act(async () =>
    byTestId("company-add-fact-form").querySelector<HTMLElement>("button[type='button']")?.click(),
  );
  // One write waits; a second document write pressed meanwhile is not taken.
  await typeAndSaveFact("Representative", "Aoba");
  await act(async () => byTestId("company-fact-delete").click());
  expect(received).toHaveLength(1);
  const founded = [...staffed, { label: "Founded", value: "Founded value" }];
  let saved = hold();
  await apply.pass(
    { ok: true },
    { ...trayOf(without("fact:Founded")), facts: founded, version: 4 },
  );
  expect(received.map((sent) => sent.intent)).toEqual(["apply-import-entries", "add-fact"]);
  expect(received[1]).toMatchObject({ label: "Representative", expectedVersion: "4" });
  const led = [...founded, { label: "Representative", value: "Aoba" }];
  await saved.pass(
    { ok: true, intent: "add-fact" },
    { ...trayOf(without("fact:Founded")), facts: led, version: 5 },
  );
  expect(received).toHaveLength(2);

  // A delete that waited leaves only while its row still holds the same fact:
  // the conflict's answer rewrote the row, so the press is not sent.
  apply = hold();
  await press(byTestId("company-conflict-confirm-conflict:Employees"));
  await act(async () => byTestId("company-fact-delete").click());
  const grown = [{ label: "Employees", value: "55 people" }, ...led.slice(1)];
  const page = { ...trayOf(without("fact:Founded", "conflict:Employees")), facts: grown };
  await apply.pass({ ok: true }, { ...page, version: 6 });
  expect(received).toHaveLength(3);

  // An apply that waited is not sent for a draft that left the page meanwhile,
  // and its hand is pressable again.
  saved = hold();
  await typeAndSaveFact("Headquarters", "Sendai");
  await press(byTestId("import-apply-fact:Office"));
  expect(spins("import-apply-fact:Office")).toBe(true);
  await saved.pass(
    { ok: true, intent: "add-fact" },
    {
      ...trayOf(without("fact:Founded", "conflict:Employees", "fact:Office", "intro")),
      facts: [...grown, { label: "Headquarters", value: "Sendai" }],
      version: 7,
    },
  );
  expect(received).toHaveLength(4);
  expect(unpressable(byTestId("import-apply-link:blog"))).toBe(false);

  // The earlier write refused: no revalidation, and the save that waited
  // leaves with the version the page still holds — another place's change
  // still meets the 409 and the band.
  const loaderRunsBefore = loaderRuns;
  apply = hold();
  await press(byTestId("import-apply-link:blog"));
  await typeAndSaveFact("Fiscal close", "March");
  expect(received).toHaveLength(5);
  responses.push(data({ intent: "add-fact", error: CONFLICT_COPY }, { status: 409 }));
  await apply.pass(data({ error: CONFLICT_COPY }, { status: 409 }));
  await flush();
  expect(loaderRuns).toBe(loaderRunsBefore);
  expect(received).toHaveLength(6);
  expect(received[5]).toMatchObject({
    intent: "add-fact",
    label: "Fiscal close",
    expectedVersion: "7",
  });
  expect(byTestId("company-facts-error").textContent).toBe(CONFLICT_COPY);
  expect(byTestId("company-import-op-error").textContent).toBe(CONFLICT_COPY);
  expect(inputByTestId(container, "company-fact-label").value).toBe("Fiscal close");
});

it("blocks further draft editing without prompting and transfers the queue when switching forms", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });
  const removed = hold();
  await act(async () => byTestId("company-fact-delete").click());
  await typeAndSaveFact("Founded", "2020");
  expect(received).toHaveLength(1);
  expect(saveOf("company-add-fact-form").getAttribute("aria-busy")).toBe("true");

  // The draft's hand would be refused its turn: no discard question, no send,
  // and the person's form stays.
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  await press(byTestId("import-edit-intro"));
  expect(confirm).not.toHaveBeenCalled();
  expect(received).toHaveLength(1);
  expect(byTestId("company-add-fact-form")).not.toBeNull();

  // Another door over the waiting editor asks, and the editor left behind
  // takes its waiting save with it: the new editor's save waits in its place.
  await press(byTestId("company-intro-edit"));
  expect(confirm).toHaveBeenCalledWith(LEAVE_CONFIRM);
  gone("company-add-fact-form");
  await setTextareaValue("md-editor-textarea", "Manually written company profile.");
  await submitForm("company-intro-form");
  expect(received).toHaveLength(1);
  expect(saveOf("company-intro-form").getAttribute("aria-busy")).toBe("true");

  const saved = hold();
  await removed.pass(
    { ok: true, intent: "delete-fact", deleted: staffed[0], index: 0 },
    { ...trayOf(walkedReview), facts: [], version: 4 },
  );
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({
    intent: "save-intro",
    expectedVersion: "4",
    openedIntro: "",
    intro: "Manually written company profile.",
  });
  await saved.pass(
    { ok: true, intent: "save-intro" },
    { ...trayOf(walkedReview), facts: [], intro: "Manually written company profile.", version: 5 },
  );
  gone("company-intro-form");
  gone("company-intro-error");
  vi.restoreAllMocks();
});

const three = ["Alpha", "Beta", "Gamma"].map((label) => ({ label, value: `${label} value` }));
const factRows = (): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-testid='company-fact-row']"));
const deleteOf = (label: string): HTMLElement => {
  const hand = factRows()
    .find((row) => row.getAttribute("aria-label") === label)
    ?.querySelector<HTMLElement>("[data-testid='company-fact-delete']");
  if (hand == null) throw new Error(`${label} delete missing`);
  return hand;
};
/** A row's “Delete” that sits a send out without being the pressed one: no spinner, the native attribute. */
const closed = (label: string): boolean => {
  const hand = deleteOf(label) as HTMLButtonElement;
  return hand.disabled && hand.getAttribute("aria-busy") === null;
};
const undoOf = (label: string): HTMLButtonElement => {
  const undo = toasts(`「${label}」を削除しました`)[0]?.querySelector<HTMLButtonElement>("button");
  if (undo == null) throw new Error(`${label} undo missing`);
  return undo;
};
/** Press a row's “Delete” from the keyboard and let its answer and the reread through. */
async function deleteFact(facts: CompanyFact[], label: string): Promise<CompanyFact[]> {
  const index = facts.findIndex((fact) => fact.label === label);
  const left = facts.filter((fact) => fact.label !== label);
  nextLoaderOverrides = { facts: left };
  responses.push({ ok: true, intent: "delete-fact", deleted: facts[index], index });
  await press(deleteOf(label));
  await flush();
  return left;
}

it("focuses the next row, previous row or add button after keyboard deletion without targeting another delete control", async () => {
  await mount({ facts: three });
  const seat = (label: string): HTMLElement => {
    const row = factRows().find((candidate) => candidate.getAttribute("aria-label") === label);
    if (row === undefined) throw new Error(`${label} row missing`);
    expect(row.getAttribute("role")).toBe("group");
    expect(row.tabIndex).toBe(-1);
    expect(row.tagName).toBe("DIV");
    return row;
  };

  // The first of three: the row after it, the same element it was before.
  const second = seat("Beta");
  let facts = await deleteFact(three, "Alpha");
  expect(received[0]).toEqual({ intent: "delete-fact", index: "0", expectedVersion: "3" });
  expect(document.activeElement).toBe(second);
  expect(second.isConnected).toBe(true);

  // The last of two: none follows, so the row before it.
  facts = await deleteFact(facts, "Gamma");
  expect(received[1]).toMatchObject({ intent: "delete-fact", index: "1" });
  expect(document.activeElement).toBe(seat("Beta"));

  // The only one: the door that adds a fact.
  await deleteFact(facts, "Beta");
  expect(factRows()).toHaveLength(0);
  expect(document.activeElement).toBe(byTestId("company-fact-add"));
});

it("focuses the open add form after deleting the final fact without changing or selecting input", async () => {
  const only = [{ label: "Alpha", value: "Alpha value" }];
  await mount({ facts: only });
  await press(byTestId("company-fact-add"));
  await beat();
  const form = byTestId("company-add-fact-form");
  const field = (testId: string): HTMLInputElement => inputByTestId(form, testId);
  await setInputValue(field("company-fact-label"), "Entered field");
  await setInputValue(field("company-fact-value"), "Entered value");
  field("company-fact-label").setSelectionRange(2, 2);

  await deleteFact(only, "Alpha");
  expect(received).toEqual([{ intent: "delete-fact", index: "0", expectedVersion: "3" }]);
  expect(factRows()).toHaveLength(0);
  expect(byTestId("company-add-fact-form")).toBe(form);
  expect(container.querySelector("[data-testid='company-fact-add']")).toBeNull();
  expect(document.activeElement).toBe(field("company-fact-label"));
  expect(field("company-fact-label").value).toBe("Entered field");
  expect(field("company-fact-value").value).toBe("Entered value");
  expect(field("company-fact-label").selectionStart).toBe(2);
  expect(field("company-fact-label").selectionEnd).toBe(2);
});

it("focuses the next row after middle deletion only for focused keyboard actions", async () => {
  await mount({ facts: three });
  const third = factRows()[2];
  let facts = await deleteFact(three, "Beta");
  expect(document.activeElement).toBe(third);

  // Not on the hand at the press: nothing is placed.
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  (document.activeElement as HTMLElement).blur();
  nextLoaderOverrides = { facts: [facts[1]] };
  responses.push({ ok: true, intent: "delete-fact", deleted: facts[0], index: 0 });
  await act(async () => deleteOf("Alpha").click());
  await flush();
  facts = [facts[1] as CompanyFact];
  expect(focus).not.toHaveBeenCalled();

  // A pointer's press on the hand that holds the focus: nothing is placed.
  const hand = deleteOf("Gamma");
  hand.focus();
  focus.mockClear();
  nextLoaderOverrides = { facts: [] };
  responses.push({ ok: true, intent: "delete-fact", deleted: facts[0], index: 0 });
  await act(async () => {
    hand.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });
  await flush();
  expect(factRows()).toHaveLength(0);
  expect(focus).not.toHaveBeenCalled();
  focus.mockRestore();
});

it("keeps focus on busy delete, suppresses repeated submissions and preserves focus on rejection", async () => {
  await mount({ facts: three });
  const second = factRows()[1];
  const first = hold();
  const hand = deleteOf("Alpha");
  await press(hand);
  expect(received).toHaveLength(1);
  expect(hand.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(hand)).toBe(true);
  expect(hand.hasAttribute("disabled")).toBe(false);
  expect(document.activeElement).toBe(hand);
  // The other rows' hands do not spin: they only sit the send out.
  expect(deleteOf("Beta").getAttribute("aria-busy")).toBeNull();
  expect((deleteOf("Beta") as HTMLButtonElement).disabled).toBe(true);

  // A second press, and a held key's repeat, on the waiting hand.
  await act(async () => {
    hand.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    hand.click();
  });
  const repeat = new KeyboardEvent("keydown", {
    key: "Enter",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    hand.dispatchEvent(repeat);
  });
  expect(repeat.defaultPrevented).toBe(true);
  expect(received).toHaveLength(1);

  await first.pass(
    { ok: true, intent: "delete-fact", deleted: three[0], index: 0 },
    { facts: three.slice(1), version: 4 },
  );
  expect(received).toHaveLength(1);
  gone("company-facts-error");
  expect(toasts("「Alpha」を削除しました")).toHaveLength(1);
  expect(document.activeElement).toBe(second);

  // Refused: the row stays, and the hand that was pressed keeps the focus.
  const refused = deleteOf("Beta");
  responses.push(data({ intent: "delete-fact", error: CONFLICT_COPY }, { status: 409 }));
  await press(refused);
  await flush();
  expect(byTestId("company-facts-error").textContent).toBe(CONFLICT_COPY);
  expect(refused.isConnected).toBe(true);
  expect(refused.getAttribute("aria-busy")).toBeNull();
  expect(document.activeElement).toBe(refused);
  // It takes a press again.
  responses.push({ ok: true, intent: "delete-fact", deleted: three[1], index: 0 });
  await press(refused);
  await flush();
  expect(received).toHaveLength(3);
});

it("shows pending queued deletion, submits once and focuses the next row", async () => {
  await mount({ facts: three });
  const second = factRows()[1];
  const save = hold();
  await typeAndSaveFact("Founded", "2020");
  const hand = deleteOf("Alpha");
  await press(hand);
  await act(async () => hand.click());
  expect(received).toHaveLength(1);
  expect(spins("company-fact-delete")).toBe(true);
  expect(document.activeElement).toBe(hand);
  // The rows beside the waiting one sit out too, and take no press.
  expect(closed("Beta")).toBe(true);
  await act(async () => deleteOf("Gamma").click());
  expect(received).toHaveLength(1);

  const founded = [...three, { label: "Founded", value: "2020" }];
  const removed = hold();
  await save.pass({ ok: true, intent: "add-fact" }, { facts: founded, version: 4 });
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({ intent: "delete-fact", index: "0", expectedVersion: "4" });
  expect(hand.getAttribute("aria-busy")).toBe("true");
  await removed.pass(
    { ok: true, intent: "delete-fact", deleted: three[0], index: 0 },
    { facts: founded.slice(1), version: 5 },
  );
  expect(received).toHaveLength(2);
  expect(document.activeElement).toBe(second);
});

it("preserves row identity and edit focus after a delayed rename refresh", async () => {
  const facts = [
    { label: "Headcount", value: "40 people" },
    { label: "Office", value: "Sendai" },
  ];
  await mount({ facts });
  const rows = () => container.querySelectorAll<HTMLElement>("[data-testid='company-fact-row']");
  const row = rows()[1];
  const door = () => rows()[1]?.querySelector<HTMLElement>("[data-testid='company-fact-edit']");

  await press(door() as HTMLElement);
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-label"), "Address");
  const gate = deferred();
  rereadGate = gate.promise;
  nextLoaderOverrides = { facts: [facts[0], { label: "Address", value: "Sendai" }], version: 4 };
  responses.push({ ok: true, intent: "update-fact" });
  await submitForm("company-update-fact-form");
  await flush();
  await beat();
  const returned = door();
  expect(document.activeElement).toBe(returned);

  rereadGate = null;
  await act(async () => gate.resolve(null));
  await flush();
  await beat();
  expect(rows()[1]).toBe(row);
  expect(row?.getAttribute("aria-label")).toBe("Address");
  expect(document.activeElement).toBe(returned);
  expect(returned?.isConnected).toBe(true);
});

it("disables other deletions without progress, suppresses same-tick repeats and restores actions with the latest version", async () => {
  await mount({ facts: three });
  const first = hold();
  // Two rows pressed in one beat: the page has not drawn the first press yet.
  await act(async () => {
    deleteOf("Alpha").click();
    deleteOf("Gamma").click();
  });
  expect(received).toHaveLength(1);
  expect(received[0]).toEqual({ intent: "delete-fact", index: "0", expectedVersion: "3" });
  expect(deleteOf("Alpha").getAttribute("aria-busy")).toBe("true");
  expect(closed("Beta")).toBe(true);
  expect(closed("Gamma")).toBe(true);
  await act(async () => deleteOf("Gamma").click());
  expect(received).toHaveLength(1);

  await first.pass(
    { ok: true, intent: "delete-fact", deleted: three[0], index: 0 },
    { facts: three.slice(1), version: 4 },
  );
  expect(factRows().map((row) => row.getAttribute("aria-label"))).toEqual(["Beta", "Gamma"]);
  expect(toasts("「Alpha」を削除しました")).toHaveLength(1);
  gone("company-facts-error");
  expect(unpressable(deleteOf("Beta"))).toBe(false);
  expect(unpressable(deleteOf("Gamma"))).toBe(false);

  // The next press leaves with the version the first one moved to — and is refused here.
  const second = hold();
  await press(deleteOf("Gamma"));
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({ intent: "delete-fact", index: "1", expectedVersion: "4" });
  expect(closed("Beta")).toBe(true);
  await second.pass(data({ intent: "delete-fact", error: CONFLICT_COPY }, { status: 409 }));
  expect(byTestId("company-facts-error").textContent).toBe(CONFLICT_COPY);
  expect(unpressable(deleteOf("Beta"))).toBe(false);
  expect(unpressable(deleteOf("Gamma"))).toBe(false);
  expect(deleteOf("Gamma").getAttribute("aria-busy")).toBeNull();
});

it("queues undo behind deletion and prior undo, using the latest version and disabling further deletes", async () => {
  await mount({ facts: three });
  await deleteFact(three, "Alpha");
  expect(received).toHaveLength(1);

  // Gamma's delete out, then the undo of Alpha.
  const removed = hold();
  await press(deleteOf("Gamma"));
  expect(received).toHaveLength(2);
  await act(async () => undoOf("Alpha").click());
  expect(received).toHaveLength(2);
  expect(closed("Beta")).toBe(true);
  let restored = hold();
  await removed.pass(
    { ok: true, intent: "delete-fact", deleted: three[2], index: 1 },
    { facts: [three[1]], version: 5 },
  );
  expect(received).toHaveLength(3);
  expect(received[2]).toEqual({
    intent: "restore-fact",
    label: "Alpha",
    value: "Alpha value",
    index: "0",
    expectedVersion: "5",
  });
  // The undo is out: the row's hand still takes no press.
  expect(closed("Beta")).toBe(true);
  await restored.pass(
    { ok: true, intent: "restore-fact" },
    { facts: [three[0], three[1]], version: 6 },
  );
  expect(received).toHaveLength(3);
  gone("company-facts-error");
  expect(factRows().map((row) => row.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
  expect(unpressable(deleteOf("Beta"))).toBe(false);

  // Two toasts, their undos pressed one after the other.
  await deleteFact([three[0], three[1]] as CompanyFact[], "Alpha");
  expect(toasts("「Gamma」を削除しました")).toHaveLength(1);
  expect(toasts("「Alpha」を削除しました")).toHaveLength(1);
  restored = hold();
  await act(async () => undoOf("Gamma").click());
  expect(received).toHaveLength(5);
  expect(received[4]).toMatchObject({ intent: "restore-fact", label: "Gamma" });
  await act(async () => undoOf("Alpha").click());
  expect(received).toHaveLength(5);
  expect(closed("Beta")).toBe(true);
  const last = hold();
  await restored.pass(
    { ok: true, intent: "restore-fact" },
    { facts: [three[1], three[2]], version: 8 },
  );
  expect(received).toHaveLength(6);
  expect(received[5]).toMatchObject({
    intent: "restore-fact",
    label: "Alpha",
    expectedVersion: "8",
  });
  await last.pass({ ok: true, intent: "restore-fact" }, { facts: three, version: 9 });
  expect(received).toHaveLength(6);
  gone("company-facts-error");
  expect(factRows()).toHaveLength(3);

  // An undo waiting behind another rail's write closes the rows' hands as well.
  await deleteFact(three, "Alpha");
  const save = hold();
  await typeAndSaveFact("Founded", "2020");
  await act(async () => undoOf("Alpha").click());
  expect(received).toHaveLength(8);
  expect(closed("Beta")).toBe(true);
  responses.push({ ok: true, intent: "restore-fact" });
  await save.pass(
    { ok: true, intent: "add-fact" },
    { facts: [...three.slice(1), { label: "Founded", value: "2020" }], version: 11 },
  );
  expect(received).toHaveLength(9);
  expect(received[8]).toMatchObject({
    intent: "restore-fact",
    label: "Alpha",
    expectedVersion: "11",
  });
  expect(unpressable(deleteOf("Beta"))).toBe(false);
});

it("keeps the disabled delete button focused and ignores clicks until the same element reactivates", async () => {
  await mount({ facts: three });
  // The focus stands on Beta's hand; Alpha is pressed without taking it (a pointer
  // in a browser that leaves the focus where it was).
  const stays = deleteOf("Beta");
  stays.focus();
  const first = hold();
  await act(async () => deleteOf("Alpha").click());
  expect(received).toHaveLength(1);
  expect(document.activeElement).toBe(stays);
  expect(stays.hasAttribute("disabled")).toBe(false);
  expect(stays.getAttribute("aria-disabled")).toBe("true");
  expect(stays.getAttribute("aria-busy")).toBeNull();
  expect(closed("Gamma")).toBe(true);
  await act(async () => stays.click());
  expect(received).toHaveLength(1);

  await first.pass(
    { ok: true, intent: "delete-fact", deleted: three[0], index: 0 },
    { facts: three.slice(1), version: 4 },
  );
  expect(deleteOf("Beta")).toBe(stays);
  expect(document.activeElement).toBe(stays);
  expect(stays.getAttribute("aria-disabled")).toBeNull();

  // The same under an undo: the toast's hand is pressed, the focus is on the row's.
  const restored = hold();
  await act(async () => undoOf("Alpha").click());
  expect(received).toHaveLength(2);
  expect(document.activeElement).toBe(stays);
  expect(stays.hasAttribute("disabled")).toBe(false);
  expect(stays.getAttribute("aria-disabled")).toBe("true");
  expect(closed("Gamma")).toBe(true);
  await restored.pass({ ok: true, intent: "restore-fact" }, { facts: three, version: 5 });
  expect(document.activeElement).toBe(stays);
  expect(stays.getAttribute("aria-disabled")).toBeNull();
  await press(stays);
  expect(received).toHaveLength(3);
  expect(received[2]).toEqual({ intent: "delete-fact", index: "1", expectedVersion: "5" });
});

const [ko, otsu, hei] = three as [CompanyFact, CompanyFact, CompanyFact];
const tei: CompanyFact = { label: "Delta", value: "Delta value" };
/** Open a fact's “Edit”, write in its “Value” and leave the caret inside the text. */
async function draftFact(label: string): Promise<HTMLInputElement> {
  const edit = factRows()
    .find((row) => row.getAttribute("aria-label") === label)
    ?.querySelector<HTMLElement>("[data-testid='company-fact-edit']");
  if (edit == null) throw new Error(`${label} edit missing`);
  await press(edit);
  await beat();
  const field = inputByTestId(container, "company-fact-value");
  await setInputValue(field, "Draft entry");
  field.focus();
  field.setSelectionRange(2, 2);
  // React puts the focus back on a field it moved, and the conversion under way is lost.
  field.addEventListener("focus", () => field.setAttribute("data-refocused", ""));
  return field;
}
/** The list as it reads, the row the form stands on in brackets. */
const factList = (): string[] =>
  factRows().map((row) => {
    const label = row.getAttribute("aria-label") ?? "";
    return row.querySelector("[data-testid='company-update-fact-form']") === null
      ? label
      : `[${label}]`;
  });
/** The very field the person is writing in, neither made again nor moved. */
function expectDraftKept(field: HTMLInputElement): void {
  expect(inputByTestId(container, "company-fact-value")).toBe(field);
  expect(field.value).toBe("Draft entry");
  expect(document.activeElement).toBe(field);
  expect(field.hasAttribute("data-refocused")).toBe(false);
  expect(field.selectionStart).toBe(2);
  expect(inputByTestId(container, "company-fact-label").value).toBe("Beta");
}
async function reread(facts: CompanyFact[], version: number): Promise<void> {
  nextLoaderOverrides = { facts, version };
  await act(async () => {
    await router.revalidate();
  });
  await flush();
}
const ROW_GONE_COPY = "Row not found. Reload the page.";

it("preserves draft edits during another row's delete and undo and submits once with the latest index and version", async () => {
  await mount({ facts: [ko, otsu] });
  const field = await draftFact("Beta");
  const status = byTestId("company-facts-status").textContent;
  const deleteKo = async (version: number) => {
    const removed = hold();
    await act(async () => deleteOf("Alpha").click());
    return () =>
      removed.pass(
        { ok: true, intent: "delete-fact", deleted: ko, index: 0 },
        { facts: [otsu], version },
      );
  };
  const draftSent = (index: string, expectedVersion: string) => ({
    intent: "update-fact",
    expectedVersion,
    index,
    openedLabel: "Beta",
    openedValue: "Beta value",
    label: "Beta",
    value: "Draft entry",
  });

  await (await deleteKo(4))();
  expect(factList()).toEqual(["[Beta]"]);
  expectDraftKept(field);
  expect(byTestId("company-facts-status").textContent).toBe(status);
  responses.push(data({ intent: "update-fact", error: CONFLICT_COPY }, { status: 409 }));
  await submitForm("company-update-fact-form");
  await flush();
  expect(received[1]).toEqual(draftSent("0", "4"));
  expectDraftKept(field);

  const restored = hold();
  await act(async () => undoOf("Alpha").click());
  await restored.pass({ ok: true, intent: "restore-fact" }, { facts: [ko, otsu], version: 5 });
  expect(factList()).toEqual(["Alpha", "[Beta]"]);
  expectDraftKept(field);

  // The save pressed while the delete is out leaves after its answer, once.
  const answer = await deleteKo(6);
  await submitForm("company-update-fact-form");
  expect(received).toHaveLength(4);
  const saved = hold();
  await answer();
  expect(received).toHaveLength(5);
  expect(received[4]).toEqual(draftSent("0", "6"));
  await saved.pass(
    { ok: true, intent: "update-fact" },
    { facts: [{ label: "Beta", value: "Draft entry" }], version: 7 },
  );
  expect(received).toHaveLength(5);
  expect(factList()).toEqual(["Beta"]);
});

it("retains the edited fact, field identity, draft and focus across inserted and removed rows", async () => {
  await mount({ facts: [ko, otsu] });
  const field = await draftFact("Beta");
  let version = 3;
  const walk = async (facts: CompanyFact[], list: string[]) => {
    version += 1;
    await reread(facts, version);
    expect(factList()).toEqual(list);
    expectDraftKept(field);
  };
  await walk([otsu], ["[Beta]"]);
  await walk([hei, otsu], ["Gamma", "[Beta]"]);
  // Above left and the tail grew, in one reread: as many rows as before.
  await walk([otsu, tei], ["[Beta]", "Delta"]);
  // The mirror: a row came above and the one below left.
  await walk([ko, otsu], ["Alpha", "[Beta]"]);
  // Renamed in another place: the form stays where it stands.
  const renamed = { label: "Revised", value: "Beta value" };
  await walk([ko, renamed], ["Alpha", "[Revised]"]);
  await walk([ko, renamed, tei], ["Alpha", "[Revised]", "Delta"]);
  await walk([ko, otsu], ["Alpha", "[Beta]"]);
  // Two rows of its name: the one it stood on, and the upper one once that cannot be told.
  await walk([ko, otsu, otsu], ["Alpha", "[Beta]", "Beta"]);
  await walk([otsu, tei, otsu], ["[Beta]", "Delta", "Beta"]);
});

it("keeps missing facts editable, rejects stale saves, reunites returning rows and focuses add on cancel", async () => {
  await mount({ facts: [ko, otsu, hei] });
  const field = await draftFact("Beta");
  // Another fact came in the same reread: Gamma was there before, so it is no Beta renamed.
  await reread([ko, hei, tei], 4);
  expect(factList()).toEqual(["Alpha", "[Beta]", "Gamma", "Delta"]);
  expectDraftKept(field);
  await reread([ko, hei], 4);
  expect(factList()).toEqual(["Alpha", "[Beta]", "Gamma"]);
  expectDraftKept(field);
  gone("company-facts-error");
  // The row above leaves too, then every other row does.
  await reread([hei], 5);
  expect(factList()).toEqual(["[Beta]", "Gamma"]);
  expectDraftKept(field);
  await reread([], 6);
  expect(factList()).toEqual(["[Beta]"]);
  expectDraftKept(field);

  await reread([ko, hei], 7);
  expectDraftKept(field);
  responses.push(data({ intent: "update-fact", error: ROW_GONE_COPY }, { status: 400 }));
  await submitForm("company-update-fact-form");
  await flush();
  expect(received[0]).toMatchObject({ index: "2", openedLabel: "Beta", value: "Draft entry" });
  expect(byTestId("company-facts-error").textContent).toBe(ROW_GONE_COPY);
  expectDraftKept(field);

  // It comes back below the rows that stood under the form: the form itself is not moved.
  await reread([ko, hei, otsu], 8);
  expect(factList()).toEqual(["Alpha", "Gamma", "[Beta]"]);
  expectDraftKept(field);

  await reread([ko, hei], 9);
  await act(async () =>
    byTestId("company-update-fact-form")
      .querySelector<HTMLElement>("button[type='button']")
      ?.click(),
  );
  await beat();
  expect(factList()).toEqual(["Alpha", "Gamma"]);
  expect(document.activeElement).toBe(byTestId("company-fact-add"));
});

it("closes only the submitting form and preserves newer drafts and focus across successful and rejected saves", async () => {
  const INTRO = "An instrumentation company.";
  const page = (facts: CompanyFact[], version: number, intro = INTRO) => ({
    facts,
    version,
    intro,
  });
  await mount(page([ko, otsu], 3));
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const editOf = (label: string): HTMLElement => {
    const door = factRows()
      .find((row) => row.getAttribute("aria-label") === label)
      ?.querySelector<HTMLElement>("[data-testid='company-fact-edit']");
    if (door == null) throw new Error(`${label} edit missing`);
    return door;
  };
  /** Write in a field and leave the focus in it, as a person typing does. */
  const typeIn = async (testId: string, text: string): Promise<HTMLInputElement> => {
    const field = inputByTestId(container, testId);
    await setInputValue(field, text);
    field.focus();
    return field;
  };
  /** The very field, neither made again nor emptied, still holding the focus. */
  const kept = (testId: string, field: HTMLElement, text: string) => {
    expect(byTestId(testId)).toBe(field);
    expect((field as HTMLInputElement).value).toBe(text);
    expect(document.activeElement).toBe(field);
  };
  /** Another door asks before the text is left; answered "cancel", the editor stays. */
  const asksBeforeLeaving = async (door: HTMLElement) => {
    const asked = confirm.mock.calls.length;
    confirm.mockReturnValueOnce(false);
    await press(door);
    expect(confirm).toHaveBeenCalledTimes(asked + 1);
    expect(confirm).toHaveBeenLastCalledWith(LEAVE_CONFIRM);
  };
  const cancelOf = (formTestId: string) =>
    act(async () =>
      byTestId(formTestId).querySelector<HTMLElement>("button[type='button']")?.click(),
    );
  const otsuNew = { label: "Beta", value: "New beta value" };

  // (a) Beta's save is out; Alpha's “Edit” opens in the wait (the question is
  // answered OK) and is written in. Beta's answer leaves Alpha as it is.
  await press(editOf("Beta"));
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-value"), otsuNew.value);
  const otsuSaved = hold();
  await submitForm("company-update-fact-form");
  await press(editOf("Alpha"));
  await beat();
  expect(confirm).toHaveBeenLastCalledWith(LEAVE_CONFIRM);
  const koField = await typeIn("company-fact-value", "Draft entry");
  await otsuSaved.pass({ ok: true, intent: "update-fact" }, page([ko, otsuNew], 4));
  await beat();
  kept("company-fact-value", koField, "Draft entry");
  expect(inputByTestId(container, "company-fact-label").value).toBe("Alpha");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  await asksBeforeLeaving(byTestId("company-intro-edit"));
  expect(byTestId("company-fact-value")).toBe(koField);
  // Alpha's own save leaves with its row and the version the reread moved on.
  koField.focus();
  const koSaved = hold();
  await submitForm("company-update-fact-form");
  expect(received.at(-1)).toEqual({
    intent: "update-fact",
    expectedVersion: "4",
    index: "0",
    openedLabel: "Alpha",
    openedValue: "Alpha value",
    label: "Alpha",
    value: "Draft entry",
  });
  const koNew = { label: "Alpha", value: "Draft entry" };
  await koSaved.pass({ ok: true, intent: "update-fact" }, page([koNew, otsuNew], 5));
  await beat();
  gone("company-update-fact-form");
  expect(document.activeElement).toBe(editOf("Alpha"));

  // The same walk, Beta's save refused: Alpha keeps all of it, the band is the facts'.
  await press(editOf("Beta"));
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-value"), "Beta again");
  const refused = hold();
  await submitForm("company-update-fact-form");
  await press(editOf("Alpha"));
  await beat();
  const koAgain = await typeIn("company-fact-value", "Second draft entry");
  await refused.pass(data({ intent: "update-fact", error: CONFLICT_COPY }, { status: 409 }));
  await beat();
  kept("company-fact-value", koAgain, "Second draft entry");
  expect(inputByTestId(container, "company-fact-label").value).toBe("Alpha");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  expect(byTestId("company-facts-error").textContent).toBe(CONFLICT_COPY);
  await cancelOf("company-update-fact-form");

  // (b) The add form's save is out; the form is closed and opened again, and written in.
  const founded = { label: "Founded", value: "2020" };
  await press(byTestId("company-fact-add"));
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-label"), founded.label);
  await setInputValue(inputByTestId(container, "company-fact-value"), founded.value);
  const added = hold();
  await submitForm("company-add-fact-form");
  await cancelOf("company-add-fact-form");
  await press(byTestId("company-fact-add"));
  await beat();
  const capital = await typeIn("company-fact-label", "Capital");
  await added.pass({ ok: true, intent: "add-fact" }, page([koNew, otsuNew, founded], 6));
  await beat();
  kept("company-fact-label", capital, "Capital");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  await cancelOf("company-add-fact-form");

  // (c) The intro the same: saved, closed and opened again in the wait, and written in.
  const introNew = "We build instrumentation SaaS.";
  await press(byTestId("company-intro-edit"));
  await beat();
  await setTextareaValue("md-editor-textarea", introNew);
  const introSaved = hold();
  await click("company-intro-save");
  await act(async () => introCancel().click());
  await press(byTestId("company-intro-edit"));
  await beat();
  await setTextareaValue("md-editor-textarea", "Company profile draft");
  const introField = byTestId("md-editor-textarea");
  introField.focus();
  await introSaved.pass(
    { ok: true, intent: "save-intro" },
    page([koNew, otsuNew, founded], 7, introNew),
  );
  await beat();
  kept("md-editor-textarea", introField, "Company profile draft");
  expect(byTestId("company-intro-status").textContent).toBe("編集中");
  await act(async () => introCancel().click());

  // (d) The add form's save is out; a fact already there opens in the wait and is written in.
  const head = { label: "Representative", value: "Smith" };
  await press(byTestId("company-fact-add"));
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-label"), head.label);
  await setInputValue(inputByTestId(container, "company-fact-value"), head.value);
  const headAdded = hold();
  await submitForm("company-add-fact-form");
  await press(editOf("Founded"));
  await beat();
  const foundedField = await typeIn("company-fact-value", "2021");
  await headAdded.pass(
    { ok: true, intent: "add-fact" },
    page([koNew, otsuNew, founded, head], 8, introNew),
  );
  await beat();
  kept("company-fact-value", foundedField, "2021");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  await asksBeforeLeaving(byTestId("company-intro-edit"));
  expect(byTestId("company-fact-value")).toBe(foundedField);

  // A save that no editor sends (a link added with every editor closed) settles as before.
  await cancelOf("company-update-fact-form");
  await setInputValue(inputByTestId(container, "company-link-url"), "https://example.com/careers");
  expect(byTestId("company-links-status").textContent).toBe("編集中");
  const linkAdded = hold();
  await click("company-link-add");
  await linkAdded.pass(
    { ok: true, intent: "add-link" },
    {
      ...page([koNew, otsuNew, founded, head], 9, introNew),
      links: [{ label: null, url: "https://example.com/careers" }],
    },
  );
  expect(byTestId("company-links-status").textContent).not.toBe("編集中");
  vi.restoreAllMocks();
});

const factEditOf = (label: string): HTMLElement => {
  const door = factRows()
    .find((row) => row.getAttribute("aria-label") === label)
    ?.querySelector<HTMLElement>("[data-testid='company-fact-edit']");
  if (door == null) throw new Error(`${label} edit missing`);
  return door;
};
/** In its in-flight face: spinning, not pressable, holding the focus. */
function waitsInFace(hand: HTMLElement, focused: HTMLElement = hand): void {
  expect(hand.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(hand)).toBe(true);
  expect(document.activeElement).toBe(focused);
}
/** Pressable, and nothing about it says a send is out. */
function idleFace(hand: HTMLElement): void {
  expect(hand.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(hand)).toBe(false);
}

it("queues a new or reopened form's save once with updated version, busy focus and trigger restoration", async () => {
  await mount({ facts: [ko, otsu] });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const otsuNew = { label: "Beta", value: "New beta value" };

  // (a) Beta's save is out; Alpha opens by its door and its save is pressed.
  await press(factEditOf("Beta"));
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-value"), otsuNew.value);
  const otsuSaved = hold();
  await submitForm("company-update-fact-form");
  await press(factEditOf("Alpha"));
  await beat();
  const koSave = saveOf("company-update-fact-form");
  idleFace(koSave);
  await setInputValue(inputByTestId(container, "company-fact-value"), "New alpha value");
  await press(koSave);
  expect(received).toHaveLength(1);
  waitsInFace(koSave);
  const koSaved = hold();
  await otsuSaved.pass({ ok: true, intent: "update-fact" }, { facts: [ko, otsuNew], version: 4 });
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({
    intent: "update-fact",
    expectedVersion: "4",
    index: "0",
    openedLabel: "Alpha",
    openedValue: "Alpha value",
    label: "Alpha",
    value: "New alpha value",
  });
  const koNew = { label: "Alpha", value: "New alpha value" };
  await koSaved.pass({ ok: true, intent: "update-fact" }, { facts: [koNew, otsuNew], version: 5 });
  await settleReturnedFocus();
  expect(received).toHaveLength(2);
  gone("company-update-fact-form");
  gone("company-facts-error");
  expect(document.activeElement).toBe(factEditOf("Alpha"));

  // (b) The add form's save is out; the form is closed and opened again, and
  // its save is pressed by Enter in a field.
  const founded = { label: "Founded", value: "2020" };
  const added = hold();
  await typeAndSaveFact(founded.label, founded.value);
  await act(async () =>
    byTestId("company-add-fact-form").querySelector<HTMLElement>("button[type='button']")?.click(),
  );
  await press(byTestId("company-fact-add"));
  await beat();
  const again = saveOf("company-add-fact-form");
  idleFace(again);
  await setInputValue(inputByTestId(container, "company-fact-label"), "Capital");
  const valueField = inputByTestId(container, "company-fact-value");
  await setInputValue(valueField, "100 million yen");
  valueField.focus();
  await act(async () => (byTestId("company-add-fact-form") as HTMLFormElement).requestSubmit());
  expect(received).toHaveLength(3);
  waitsInFace(again, valueField);
  const capitalSaved = hold();
  await added.pass(
    { ok: true, intent: "add-fact" },
    { facts: [koNew, otsuNew, founded], version: 6 },
  );
  expect(received).toHaveLength(4);
  expect(received[3]).toEqual({
    intent: "add-fact",
    expectedVersion: "6",
    label: "Capital",
    value: "100 million yen",
  });
  await capitalSaved.pass(
    { ok: true, intent: "add-fact" },
    {
      facts: [koNew, otsuNew, founded, { label: "Capital", value: "100 million yen" }],
      version: 7,
    },
  );
  await settleReturnedFocus();
  expect(received).toHaveLength(4);
  gone("company-add-fact-form");
  expect(document.activeElement).toBe(byTestId("company-fact-add"));
  vi.restoreAllMocks();
});

it("queues introduction, link, alias and name writes once behind pending fact saves with progress", async () => {
  const page = {
    links: [{ label: null, url: "https://example.com/blog" }],
    knownNames: [{ id: "kn-1", name: "Aoba Instruments" }],
  };
  await mount(page);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const hands: Array<{
    name: string;
    press: () => Promise<void>;
    spinner: string | null;
    sent: (version: string) => Record<string, unknown>;
  }> = [
    {
      name: "Save company profile",
      press: async () => {
        await press(byTestId("company-intro-edit"));
        await beat();
        await setTextareaValue("md-editor-textarea", "An instrumentation company.");
        await press(byTestId("company-intro-save"));
      },
      spinner: "company-intro-save",
      sent: (version) => ({
        intent: "save-intro",
        expectedVersion: version,
        intro: "An instrumentation company.",
      }),
    },
    {
      name: "リンクを足す",
      press: async () => {
        await setInputValue(
          inputByTestId(container, "company-link-url"),
          "https://example.com/careers",
        );
        await press(byTestId("company-link-add"));
      },
      spinner: "company-link-add",
      sent: (version) => ({
        intent: "add-link",
        expectedVersion: version,
        url: "https://example.com/careers",
      }),
    },
    {
      name: "Add alias",
      press: async () => {
        await setInputValue(inputByTestId(container, "company-known-name-input"), "Aoba");
        await press(byTestId("company-known-name-add"));
      },
      spinner: "company-known-name-add",
      sent: () => ({ intent: "add-known-name", name: "Aoba" }),
    },
    {
      name: "Save organization name",
      press: async () => {
        await setInputValue(
          inputByTestId(container, "company-name-input"),
          "Aoba Instruments Ltd.",
        );
        await press(byTestId("company-name-submit"));
      },
      spinner: "company-name-submit",
      sent: () => ({ intent: "rename", name: "Aoba Instruments Ltd." }),
    },
    {
      name: "Delete link row",
      press: () => press(byTestId("company-link-delete")),
      spinner: null,
      sent: (version) => ({ intent: "delete-link", index: "0", expectedVersion: version }),
    },
    {
      name: "Delete alias row",
      press: () => press(byTestId("company-known-name-delete")),
      spinner: null,
      sent: () => ({ intent: "remove-known-name", knownNameId: "kn-1" }),
    },
  ];
  let facts: CompanyFact[] = [];
  let version = 3;
  for (const [turn, hand] of hands.entries()) {
    const fact = { label: `Field ${turn}`, value: "Value" };
    const factSaved = hold();
    await typeAndSaveFact(fact.label, fact.value);
    const before = received.length;
    await hand.press();
    expect(received, hand.name).toHaveLength(before);
    if (hand.spinner !== null) waitsInFace(byTestId(hand.spinner));
    const handSaved = hold();
    facts = [...facts, fact];
    version += 1;
    await factSaved.pass({ ok: true, intent: "add-fact" }, { ...page, facts, version });
    expect(received, hand.name).toHaveLength(before + 1);
    expect(received.at(-1), hand.name).toMatchObject(hand.sent(String(version)));
    version += 1;
    await handSaved.pass(
      { ok: true, intent: String(received.at(-1)?.intent) },
      { ...page, facts, version },
    );
    expect(received, hand.name).toHaveLength(before + 1);
    gone("company-facts-error");
    gone("company-links-error");
    gone("company-known-names-error");
    gone("company-intro-error");
    gone("company-name-error");
    if (container.querySelector("[data-testid='company-intro-form']") !== null)
      await act(async () => introCancel().click());
  }

  // An add that waited for its own list's row “Delete” keeps what was typed
  // through that answer: only its own saved add empties the field.
  for (const [remove, field, add, typed, left] of [
    [
      "company-link-delete",
      "company-link-url",
      "company-link-add",
      "https://example.com/jobs",
      { knownNames: page.knownNames },
    ],
    [
      "company-known-name-delete",
      "company-known-name-input",
      "company-known-name-add",
      "Aoba Keiso",
      { links: page.links },
    ],
  ] as const) {
    const removed = hold();
    await press(byTestId(remove));
    await setInputValue(inputByTestId(container, field), typed);
    await press(byTestId(add));
    const before = received.length;
    const addSaved = hold();
    version += 1;
    await removed.pass(
      { ok: true, intent: String(received.at(-1)?.intent) },
      { ...left, facts, version },
    );
    expect(received).toHaveLength(before + 1);
    expect(Object.values(received.at(-1) ?? {})).toContain(typed);
    version += 1;
    await addSaved.pass(
      { ok: true, intent: String(received.at(-1)?.intent) },
      { ...page, facts, version },
    );
    expect(inputByTestId(container, field).value).toBe("");
  }
  vi.restoreAllMocks();
});

it("sends queued link deletions only when the original link still occupies the row", async () => {
  const [blog, careers, news] = ["blog", "careers", "news"].map(
    (path): CompanyLink => ({ label: path, url: `https://example.com/${path}` }),
  ) as [CompanyLink, CompanyLink, CompanyLink];
  await mount({ links: [blog, careers, news] });
  const deleteAt = (row: number): HTMLElement => {
    const hand = container.querySelectorAll<HTMLElement>("[data-testid='company-link-delete']")[
      row
    ];
    if (hand === undefined) throw new Error(`row ${row} delete missing`);
    return hand;
  };

  // blog's “Delete” is out; careers' waits. blog's answer moves careers up a
  // row and news into the row careers was pressed on: nothing is sent.
  const first = hold();
  await press(deleteAt(0));
  await press(deleteAt(1));
  expect(received).toHaveLength(1);
  await first.pass({ ok: true, intent: "delete-link" }, { links: [careers, news], version: 4 });
  expect(received).toHaveLength(1);
  expect(container.querySelectorAll("[data-testid='company-link-row']")).toHaveLength(2);

  // A row that still holds what was pressed leaves at its turn, with the version read again.
  const second = hold();
  await press(deleteAt(1));
  await press(deleteAt(0));
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({ intent: "delete-link", index: "1", expectedVersion: "4" });
  responses.push({ ok: true, intent: "delete-link" });
  await second.pass({ ok: true, intent: "delete-link" }, { links: [careers], version: 5 });
  expect(received).toHaveLength(3);
  expect(received[2]).toEqual({ intent: "delete-link", index: "0", expectedVersion: "5" });
});

it("keeps editing after rejected retries and clears warnings after successful fact retries", async () => {
  await mount({ facts: [ko, otsu] });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const edits = () =>
    container.querySelectorAll<HTMLButtonElement>("[data-testid='company-fact-edit']");
  await act(async () => edits()[0]?.click());
  await setInputValue(inputByTestId(container, "company-fact-value"), "New alpha value");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");

  responses.push(CUT);
  await submitForm("company-update-fact-form");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  responses.push(
    data({ intent: "update-fact", error: "This row was already deleted." }, { status: 400 }),
  );
  await click("send-failed-retry");
  await flush();
  expect(received).toHaveLength(2);
  expect(byTestId("company-facts-status").textContent).toBe("編集中");

  responses.push(CUT);
  await submitForm("company-update-fact-form");
  await flush();
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  responses.push({ ok: true, intent: "update-fact" });
  await click("send-failed-retry");
  await flush();
  expect(received).toHaveLength(4);
  expect(received[3]).toMatchObject({
    intent: "update-fact",
    label: "Alpha",
    value: "New alpha value",
  });
  expect(toasts(jaCompany.facts.savedNote)).toHaveLength(1);
  expect(container.querySelector("[data-testid='company-update-fact-form']")).toBeNull();
  expect(byTestId("company-facts-status").textContent).not.toBe("編集中");
  await act(async () => {
    await router.navigate("/company/tell");
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/company/tell");
  vi.restoreAllMocks();
});

it("clears editing and navigation warnings after successfully retrying link additions", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await setInputValue(inputByTestId(container, "company-link-url"), "https://example.com/careers");
  expect(byTestId("company-links-status").textContent).toBe("編集中");
  responses.push(CUT);
  await click("company-link-add");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();
  expect(byTestId("company-links-status").textContent).toBe("編集中");

  responses.push({ ok: true, intent: "add-link" });
  await click("send-failed-retry");
  await flush();
  const sent = { intent: "add-link", expectedVersion: "3", url: "https://example.com/careers" };
  expect(received).toEqual([sent, sent]);
  expect(toasts(jaCompany.links.addedNote)).toHaveLength(1);
  expect(container.querySelector("[data-testid='company-links-status']")?.textContent).not.toBe(
    "編集中",
  );
  await act(async () => {
    await router.navigate("/company/tell");
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/company/tell");
  vi.restoreAllMocks();
});

it("preserves a different fact's draft and editing state after a successful retry (D-444)", async () => {
  await mount({ facts: [ko, otsu] });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const editOf = (label: string): HTMLElement => {
    const door = factRows()
      .find((row) => row.getAttribute("aria-label") === label)
      ?.querySelector<HTMLElement>("[data-testid='company-fact-edit']");
    if (door == null) throw new Error(`${label} edit missing`);
    return door;
  };
  await press(editOf("Beta"));
  await beat();
  await setInputValue(inputByTestId(container, "company-fact-value"), "New beta value");
  responses.push(CUT);
  await submitForm("company-update-fact-form");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();

  await press(editOf("Alpha"));
  await beat();
  expect(confirm).toHaveBeenLastCalledWith(LEAVE_CONFIRM);
  const koField = inputByTestId(container, "company-fact-value");
  await setInputValue(koField, "Draft entry");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");

  responses.push({ ok: true, intent: "update-fact" });
  await click("send-failed-retry");
  await flush();
  expect(received.at(-1)).toMatchObject({
    intent: "update-fact",
    label: "Beta",
    value: "New beta value",
  });
  expect(toasts(jaCompany.facts.savedNote)).toHaveLength(1);
  expect(byTestId("company-fact-value")).toBe(koField);
  expect(koField.value).toBe("Draft entry");
  expect(inputByTestId(container, "company-fact-label").value).toBe("Alpha");
  expect(byTestId("company-facts-status").textContent).toBe("編集中");
  vi.restoreAllMocks();
});

const OTHER_RAILS = [
  {
    rail: "Apply import draft as is",
    page: { ...trayOf(walkedReview), facts: staffed },
    pressOther: () => press(byTestId("import-apply-fact:Office")),
    answer: { ok: true },
    after: {
      ...trayOf(without("fact:Office")),
      facts: [...staffed, factDraft("Office")],
      version: 4,
    },
    intent: "apply-import-entries",
  },
  {
    rail: "Delete fact row",
    page: { facts: staffed },
    pressOther: () => press(byTestId("company-fact-delete")),
    answer: { ok: true, intent: "delete-fact", deleted: staffed[0], index: 0 },
    after: { facts: [], version: 4 },
    intent: "delete-fact",
  },
] as const;

async function cutIntroSave(text: string): Promise<void> {
  await press(byTestId("company-intro-edit"));
  await beat();
  await setTextareaValue("md-editor-textarea", text);
  responses.push(CUT);
  await click("company-intro-save");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();
}

it.each(OTHER_RAILS)(
  "focuses only the busy retry while waiting for $rail and restores save focus before resubmitting once with the latest version",
  async ({ page, pressOther, answer, after, intent }) => {
    await mount(page);
    await cutIntroSave("Resubmitted company profile.");
    const other = hold();
    await pressOther();
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ intent, expectedVersion: "3" });

    const resent = hold();
    await press(byTestId("send-failed-retry"));
    await flush();
    expect(received).toHaveLength(2);
    expect(spins("send-failed-retry")).toBe(true);
    expect(document.activeElement).toBe(byTestId("send-failed-retry"));
    const save = byTestId("company-intro-save");
    expect(save.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(save)).toBe(false);

    await other.pass(answer, after);
    gone("send-failed");
    expect(received).toHaveLength(3);
    expect(received[2]).toMatchObject({
      intent: "save-intro",
      intro: "Resubmitted company profile.",
      expectedVersion: "4",
    });
    expect(document.activeElement).toBe(byTestId("company-intro-save"));

    await resent.pass(
      { ok: true, intent: "save-intro" },
      { ...after, intro: "Resubmitted company profile.", version: 5 },
    );
    await beat();
    expect(received).toHaveLength(3);
    gone("company-intro-error");
    expect(toasts(jaCompany.intro.savedNote)).toHaveLength(1);
    expect(container.querySelector("[data-testid='md-editor-textarea']")).toBeNull();
    expect(document.activeElement).toBe(byTestId("company-intro-edit"));
  },
);

it("disables retry during saves or queued writes but permits it during imports alone", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });
  await cutIntroSave("Resubmitted company profile.");
  const retry = () => byTestId("send-failed-retry") as HTMLButtonElement;
  expect(retry().disabled).toBe(false);

  // Another form's save on the save rail.
  await setInputValue(inputByTestId(container, "company-link-url"), "https://example.com/careers");
  const link = hold();
  await click("company-link-add");
  expect(received).toHaveLength(2);
  expect(retry().disabled).toBe(true);
  await link.pass(
    { ok: true, intent: "add-link" },
    { ...trayOf(walkedReview), facts: staffed, version: 4 },
  );

  // The banner went with that answer (D-248): cut the intro save again.
  responses.push(CUT);
  await click("company-intro-save");
  await flush();
  expect(retry().disabled).toBe(false);

  // Only the apply rail sends: the hand is pressable.
  const apply = hold();
  await press(byTestId("import-apply-fact:Office"));
  expect(received).toHaveLength(4);
  expect(retry().disabled).toBe(false);
  // A row's “Delete” waits its turn: the hand is out of reach.
  await act(async () => byTestId("company-fact-delete").click());
  expect(received).toHaveLength(4);
  expect(retry().disabled).toBe(true);
  expect(retry().getAttribute("aria-busy")).toBeNull();
  await act(async () => retry().click());
  responses.push({ ok: true, intent: "delete-fact", deleted: staffed[0], index: 0 });
  await apply.pass({ ok: true }, { ...trayOf(without("fact:Office")), facts: staffed, version: 5 });
  await flush();
  expect(received.map((post) => post.intent)).toEqual([
    "save-intro",
    "add-link",
    "save-intro",
    "apply-import-entries",
    "delete-fact",
  ]);
});

it("cancels queued retry and stops progress when closing the introduction form", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });
  await cutIntroSave("Resubmitted company profile.");
  const apply = hold();
  await press(byTestId("import-apply-fact:Office"));
  await press(byTestId("send-failed-retry"));
  expect(spins("send-failed-retry")).toBe(true);

  await act(async () => introCancel().click());
  expect(byTestId("send-failed-retry").getAttribute("aria-busy")).toBeNull();
  await apply.pass({ ok: true }, { ...trayOf(without("fact:Office")), version: 4 });
  await flush();
  expect(received.map((post) => post.intent)).toEqual(["save-intro", "apply-import-entries"]);
});

it("immediately retries unversioned alias additions during imports", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });
  await setInputValue(inputByTestId(container, "company-known-name-input"), "Aoba Instruments");
  responses.push(CUT);
  await click("company-known-name-add");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();

  const apply = hold();
  await press(byTestId("import-apply-fact:Office"));
  responses.push({ ok: true, intent: "add-known-name", outcome: "added" });
  await press(byTestId("send-failed-retry"));
  await flush();
  expect(received.map((post) => post.intent)).toEqual([
    "add-known-name",
    "apply-import-entries",
    "add-known-name",
  ]);
  await apply.pass({ ok: true }, { ...trayOf(without("fact:Office")), version: 4 });
});

it("discards queued deletion retries if the link changes before submission", async () => {
  const [blog, careers, news] = ["blog", "careers", "news"].map(
    (path): CompanyLink => ({ label: path, url: `https://example.com/${path}` }),
  ) as [CompanyLink, CompanyLink, CompanyLink];
  await mount({ ...trayOf(walkedReview), facts: staffed, links: [blog, careers] });
  const secondRow = container.querySelectorAll<HTMLElement>(
    "[data-testid='company-link-delete']",
  )[1];
  if (secondRow === undefined) throw new Error("row 1 delete missing");
  responses.push(CUT);
  await act(async () => secondRow.click());
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();

  const apply = hold();
  await press(byTestId("import-apply-fact:Office"));
  await press(byTestId("send-failed-retry"));
  expect(spins("send-failed-retry")).toBe(true);
  await apply.pass(
    { ok: true },
    { ...trayOf(without("fact:Office")), facts: staffed, links: [careers, news], version: 4 },
  );
  await flush();
  expect(received.map((post) => post.intent)).toEqual(["delete-link", "apply-import-entries"]);
});

it("drops pending retries when switching forms", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  await cutIntroSave("Resubmitted company profile.");
  const apply = hold();
  await press(byTestId("import-apply-fact:Office"));
  await press(byTestId("send-failed-retry"));
  expect(spins("send-failed-retry")).toBe(true);

  await press(byTestId("company-fact-add"));
  await beat();
  expect(confirm).toHaveBeenCalled();
  expect(byTestId("send-failed-retry").getAttribute("aria-busy")).toBeNull();
  await apply.pass({ ok: true }, { ...trayOf(without("fact:Office")), facts: staffed, version: 4 });
  await flush();
  expect(received.map((post) => post.intent)).toEqual(["save-intro", "apply-import-entries"]);
  vi.restoreAllMocks();
});

it("immediately retries if the form was already closed", async () => {
  await mount({ ...trayOf(walkedReview), facts: staffed });
  await cutIntroSave("Resubmitted company profile.");
  await act(async () => introCancel().click());
  const apply = hold();
  await press(byTestId("import-apply-fact:Office"));
  responses.push({ ok: true, intent: "save-intro" });
  await press(byTestId("send-failed-retry"));
  await flush();
  expect(received.map((post) => post.intent)).toEqual([
    "save-intro",
    "apply-import-entries",
    "save-intro",
  ]);
  expect(received[2]).toMatchObject({
    intro: "Resubmitted company profile.",
    expectedVersion: "3",
  });
  await apply.pass({ ok: true }, { ...trayOf(without("fact:Office")), facts: staffed, version: 4 });
});

it.each([{ busy: false }, { busy: true }])(
  "retries the original link deletion with its original version without deleting its replacement when busy is $busy",
  async ({ busy }) => {
    const [blog, careers, news] = ["blog", "careers", "news"].map(
      (path): CompanyLink => ({ label: path, url: `https://example.com/${path}` }),
    ) as [CompanyLink, CompanyLink, CompanyLink];
    await mount({ ...trayOf(walkedReview), facts: staffed, links: [blog, careers, news] });
    const secondRow = container.querySelectorAll<HTMLElement>(
      "[data-testid='company-link-delete']",
    )[1];
    if (secondRow === undefined) throw new Error("row 1 delete missing");
    responses.push(CUT);
    await act(async () => secondRow.click());
    await flush();

    // A reread (the import tray's poll, another tab) moves news into row 1;
    // the Banner stays: no send reached a verdict.
    nextLoaderOverrides = {
      ...trayOf(walkedReview),
      facts: staffed,
      links: [blog, news],
      version: 4,
    };
    await act(async () => {
      await router.revalidate();
    });
    await flush();
    expect(byTestId("send-failed")).not.toBeNull();
    const apply = busy ? hold() : null;
    if (busy) await press(byTestId("import-apply-fact:Office"));

    responses.push(
      data({ intent: "delete-link", error: CONFLICT_COPY }, { status: 409 }) as unknown,
    );
    await press(byTestId("send-failed-retry"));
    await flush();
    const deletes = received.filter((post) => post.intent === "delete-link");
    expect(deletes).toEqual([
      { intent: "delete-link", index: "1", expectedVersion: "3" },
      { intent: "delete-link", index: "1", expectedVersion: "3" },
    ]);
    expect(byTestId("company-links-error").textContent).toBe(CONFLICT_COPY);
    await apply?.pass(
      { ok: true },
      { ...trayOf(without("fact:Office")), links: [blog, news], version: 5 },
    );
    await flush();
    expect(received.filter((post) => post.intent === "delete-link")).toHaveLength(2);
  },
);
