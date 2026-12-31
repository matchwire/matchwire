// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  RouterProvider,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, expect, it } from "vitest";
import { RouteErrorContent } from "../components/shell/route-error";
import { settleReturnedFocus } from "../components/ui/overlay-open-focus.test-helper";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import jaSettings from "../locales/ja/settings.json";
import { inputByTestId, setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/privacy";
import PrivacyPanel, { clientAction } from "./privacy";
import { unpressable } from "../testing/unpressable";

// Only the automatic sharing and exclusions sections can submit changes.
declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const EMPTY: LoaderData = {
  metaTitle: "Privacy — matchwire",
  sharedCompanies: [],
  identityPolicy: "on_match",
  emailPolicy: "on_scheduling",
  phonePolicy: "on_scheduling",
  phoneRowVisible: false,
  materialsSummary: [],
  autoSharedMaterials: [],
  ledger: { entries: [], total: 0, page: 1, pageCount: 1 },
  refusals: [],
  derivedRefusals: [],
  timeZone: null,
};

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];

function Host() {
  const loaderData = useLoaderData() as LoaderData;
  return <PrivacyPanel {...({ loaderData } as unknown as Route.ComponentProps)} />;
}

/** A response the test resolves later, holding the fetcher in flight. */
function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function mount(overrides: Partial<LoaderData> = {}): Promise<void> {
  received = [];
  responses = [];
  router = createMemoryRouter(
    [
      {
        path: "/privacy",
        loader: (): LoaderData => ({ ...EMPTY, ...overrides }),
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true, surface: "consent" };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
      {
        path: "/api/organizations",
        loader: () => ({ hits: [{ id: "org-1", name: "Company A" }] }),
      },
    ],
    { initialEntries: ["/privacy"] },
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
  await settleReturnedFocus();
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

/** Real-timer wait (the 300ms debounce + the search loader) until the picker's row settles. */
async function settlePickerOption(index: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (container.querySelector(`[data-testid='refusals-picker-option-${index}']`) === null) {
    if (Date.now() > deadline) throw new Error("picker option never settled");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

function toasts(text: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

it("omits section 2 row actions even when every candidacy has ended", async () => {
  await mount({
    sharedCompanies: [
      {
        organizationId: "org-1",
        organizationName: "Company A",
        nameShared: true,
        contacts: [],
        materials: [],
        candidacies: [],
        shareEnds: { daysLeft: 3, href: "/engagements/3a411111-1111-4111-8111-111111111111" },
      },
    ],
  });
  expect(container.querySelector("[data-testid='consent-withdraw-org-1']")).toBeNull();
  expect(container.querySelector("[data-testid='shared-grace-org-1']")).not.toBeNull();
  expect(received).toHaveLength(0);
});

it("interpolates the company into the catalog confirmation without mentioning a match", async () => {
  await mount({
    refusals: [{ id: "ref-3", companyName: "Company B", officialName: null }],
  });
  await click("refusals-revoke-ref-3");
  const question = byTestId("refusals-row-ref-3").textContent ?? "";
  // While another hand's send is on the rail, the open question's confirm
  // is held too (D-363).
  const other = deferred();
  responses.push(other.promise);
  await selectStage("privacy-identity-policy", "on_interview_passed");
  expect(unpressable(byTestId("refusals-revoke-confirm-ref-3") as HTMLButtonElement)).toBe(true);
  other.resolve({ ok: true, surface: "identity" });
  await flush();
  received = [];
  expect(question).toContain(
    jaSettings.refusals.revokeQuestion.replace("{organizationName}", "Company B"),
  );
  expect(question).not.toContain("成立");

  // The accepted revoke folds the question; the trigger it folds back to
  // wears the send (D-363, D-253's reading).
  const pending = deferred();
  responses.push(pending.promise);
  await click("refusals-revoke-confirm-ref-3");
  expect(container.querySelector("[data-testid='refusals-revoke-confirm-ref-3']")).toBeNull();
  const trigger = byTestId("refusals-revoke-ref-3") as HTMLButtonElement;
  expect(unpressable(trigger)).toBe(true);
  expect(trigger.getAttribute("aria-busy")).toBe("true");
  pending.resolve({ ok: true, surface: "refusals" });
  await flush();
  expect(received).toEqual([{ _action: "revoke-refusal", refusalId: "ref-3" }]);
});

it("focuses the named excluded companies section after removing a row (D-420)", async () => {
  const read: Partial<LoaderData> = {
    refusals: [
      { id: "ref-3", companyName: "Company B", officialName: null },
      { id: "ref-4", companyName: "Company C", officialName: null },
    ],
  };
  await mount(read);
  const frame = byTestId("privacy-section-refusals");
  expect(frame.hasAttribute("data-list-frame")).toBe(true);
  expect(frame.getAttribute("tabindex")).toBe("-1");
  const name = document.getElementById(frame.getAttribute("aria-labelledby") ?? "");
  expect(name?.textContent).toBe(jaSettings.privacy.refusalsHeading);

  await click("refusals-revoke-ref-3");
  byTestId("refusals-revoke-confirm-ref-3").focus();
  // The answer's read no longer carries the row.
  read.refusals = [{ id: "ref-4", companyName: "Company C", officialName: null }];
  await click("refusals-revoke-confirm-ref-3");
  await flush();
  await settleReturnedFocus();
  expect(container.querySelector("[data-testid='refusals-row-ref-3']")).toBeNull();
  expect(document.activeElement).toBe(frame);
});

it("shows typed 400 server text in refusals-error without a toast (AC2)", async () => {
  await mount();

  // No selection yet: the add button stays disabled (AC3's third clause).
  expect(unpressable(byTestId("refusals-add") as HTMLButtonElement)).toBe(true);
  // Pick through the search combobox: typing dispatches the
  // debounced `/api/organizations` fetch; the settled row is index-addressed.
  await setInputValue(inputByTestId(container, "refusals-picker-input"), "Company A");
  await settlePickerOption(0);
  await click("refusals-picker-option-0");
  // The pick arms the add button.
  expect(unpressable(byTestId("refusals-add") as HTMLButtonElement)).toBe(false);
  responses.push(
    data({ error: "Cannot decline this company.", surface: "refusals" }, { status: 400 }),
  );
  await click("refusals-add");
  await flush();

  expect(received[0]).toEqual({ _action: "add-refusal", refusedOrgId: "org-1" });
  expect(byTestId("refusals-error").textContent).toBe("Cannot decline this company.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("posts only companyName from the create row for unmatched names", async () => {
  await mount();

  await setInputValue(inputByTestId(container, "refusals-picker-input"), "Unregistered Trading");
  // The search settles on the create row (the stubbed route returns Company A,
  // which does not cover the typed name by the fold key).
  const deadline = Date.now() + 3000;
  while (container.querySelector("[data-testid='refusals-picker-create']") === null) {
    if (Date.now() > deadline) throw new Error("create row never settled");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
  await click("refusals-picker-create");
  expect(unpressable(byTestId("refusals-add") as HTMLButtonElement)).toBe(false);

  responses.push({ ok: true, surface: "refusals" });
  await click("refusals-add");
  await flush();

  // The name arm alone — no empty refusedOrgId rides beside it.
  expect(received[0]).toEqual({ _action: "add-refusal", companyName: "Unregistered Trading" });
  expect(toasts(jaSettings.privacy.refusalsSaved)).toHaveLength(1);
});

it("accepts suggestions via fetcher without navigation, spins only the chosen action, disables others and clears linked suggestions on revalidation (D-363)", async () => {
  const other = { id: "ref-8", companyName: "Fuga", officialName: null };
  const overrides: Partial<LoaderData> = {
    refusals: [
      {
        id: "ref-7",
        companyName: "Hoge",
        officialName: null,
        suggestions: [
          { organizationId: "org-a", officialName: "Hoge Inc." },
          { organizationId: "org-b", officialName: "Hoge Ltd." },
        ],
      },
      other,
    ],
  };
  await mount(overrides);
  expect(container.querySelector("[data-testid='refusals-suggest-ref-7']")).not.toBeNull();
  // A pick arms “Add”, so its disabled face below is the send's alone.
  await setInputValue(inputByTestId(container, "refusals-picker-input"), "Company A");
  await settlePickerOption(0);
  await click("refusals-picker-option-0");
  expect(unpressable(byTestId("refusals-add") as HTMLButtonElement)).toBe(false);

  const pending = deferred();
  responses.push(pending.promise);
  // What the server's next load says: the row is bound now, nothing to ask.
  overrides.refusals = [{ id: "ref-7", companyName: "Hoge", officialName: "Hoge Inc." }, other];
  await click("refusals-suggest-yes-ref-7-org-a");
  // A fetcher submission, never a navigation: the router's navigation stays idle.
  expect(router.state.navigation.state).toBe("idle");
  const yes = byTestId("refusals-suggest-yes-ref-7-org-a") as HTMLButtonElement;
  expect(unpressable(yes)).toBe(true);
  expect(yes.getAttribute("aria-busy")).toBe("true");
  for (const hand of [
    "refusals-suggest-no-ref-7-org-a",
    "refusals-suggest-yes-ref-7-org-b",
    "refusals-revoke-ref-7",
    "refusals-revoke-ref-8",
    "refusals-add",
    "privacy-identity-policy",
  ]) {
    const element = byTestId(hand) as HTMLButtonElement | HTMLSelectElement;
    expect(unpressable(element), hand).toBe(true);
    expect(element.getAttribute("aria-busy"), hand).toBeNull();
  }
  pending.resolve({ ok: true, surface: "refusals" });
  await flush();

  expect(received).toEqual([
    { _action: "confirm-suggestion", refusalId: "ref-7", organizationId: "org-a" },
  ]);
  expect(router.state.location.pathname).toBe("/privacy");
  expect(container.querySelector("[data-testid='refusals-suggest-ref-7']")).toBeNull();
  expect(byTestId("refusals-official-ref-7").textContent).toContain("Hoge Inc.");
  expect(toasts(jaSettings.privacy.refusalsSaved)).toHaveLength(1);
});

it("posts only organizationId to dismiss a suggestion and removes only that suggestion on revalidation", async () => {
  const overrides: Partial<LoaderData> = {
    refusals: [
      {
        id: "ref-7",
        companyName: "Hoge",
        officialName: null,
        suggestions: [
          { organizationId: "org-a", officialName: "Hoge Inc." },
          { organizationId: "org-b", officialName: "Hoge Ltd." },
        ],
      },
    ],
  };
  await mount(overrides);

  responses.push({ ok: true, surface: "refusals" });
  overrides.refusals = [
    {
      id: "ref-7",
      companyName: "Hoge",
      officialName: null,
      suggestions: [{ organizationId: "org-b", officialName: "Hoge Ltd." }],
    },
  ];
  await click("refusals-suggest-no-ref-7-org-a");
  expect(router.state.navigation.state).toBe("idle");
  await flush();

  expect(received).toEqual([{ _action: "dismiss-suggestion", organizationId: "org-a" }]);
  expect(router.state.location.pathname).toBe("/privacy");
  expect(container.querySelector("[data-testid='refusals-suggest-org-ref-7-org-a']")).toBeNull();
  expect(
    container.querySelector("[data-testid='refusals-suggest-org-ref-7-org-b']"),
  ).not.toBeNull();
  expect(toasts(jaSettings.privacy.refusalsSaved)).toHaveLength(1);
});

it("keeps a single POST alive on repeated clicks and disables all section 1 selects without spinners (AC3, D-363)", async () => {
  await mount({ materialsSummary: [MATERIAL], phoneRowVisible: true });
  const pending = deferred();
  responses.push(pending.promise);
  const selects = [
    "privacy-identity-policy",
    "privacy-email-policy",
    "privacy-phone-policy",
    `privacy-material-policy-${MATERIAL.materialId}`,
  ].map((testId) => byTestId(testId) as HTMLSelectElement);

  // Dispatch #1: the identity row's select change rides the same rail.
  await selectStage("privacy-identity-policy", "on_interview_passed");
  // While the rail carries it, no row's select can be changed — a change
  // then would show a stage the rail drops — and a select has no seat for
  // a spinner, so nothing on the page spins.
  expect(selects.map((select) => select.disabled)).toEqual([true, true, true, true]);
  expect(container.querySelectorAll("[aria-busy='true']")).toHaveLength(0);
  // Hammer the select while the POST is in flight: the rail IGNORES
  // further submissions (submitSave returns false).
  await selectStage("privacy-identity-policy", "private");
  await selectStage("privacy-identity-policy", "on_scheduling");
  expect(received).toHaveLength(1);

  // The in-flight POST completes intact — its toast is the proof it was
  // never aborted by the rapid re-changes.
  pending.resolve({ ok: true, surface: "identity" });
  await flush();
  expect(received).toHaveLength(1);
  expect(toasts(jaSettings.privacy.consentSaved)).toHaveLength(1);
  expect(selects.map((select) => select.disabled)).toEqual([false, false, false, false]);
});

it("restores select focus after submission only if focus fell back to the page (D-363)", async () => {
  await mount();
  const identity = byTestId("privacy-identity-policy") as HTMLSelectElement;
  const first = deferred();
  responses.push(first.promise);

  // A browser drops the focus of a select it disables onto the page; jsdom
  // keeps it there and refuses to blur a disabled element, so the test drops
  // it the moment before the change that disables it.
  identity.focus();
  identity.blur();
  await selectStage("privacy-identity-policy", "on_interview_passed");
  expect(unpressable(identity)).toBe(true);
  expect(document.activeElement).toBe(document.body);
  first.resolve({ ok: true, surface: "identity" });
  await flush();
  expect(document.activeElement).toBe(identity);

  // A focus the person moved elsewhere during the send stays there.
  const second = deferred();
  responses.push(second.promise);
  const email = byTestId("privacy-email-policy") as HTMLSelectElement;
  email.focus();
  await selectStage("privacy-email-policy", "private");
  const picker = inputByTestId(container, "refusals-picker-input");
  act(() => picker.focus());
  second.resolve({ ok: true, surface: "identity" });
  await flush();
  expect(received).toHaveLength(2);
  expect(document.activeElement).toBe(picker);
});

it("immediately updates the name select and sends set-disclosure-policy via fetcher without confirmation (D-113)", async () => {
  await mount();
  responses.push({ ok: true, surface: "identity" });

  // The default stage is selected; no confirm furniture exists on the row.
  const select = byTestId("privacy-identity-policy") as HTMLSelectElement;
  expect(select.value).toBe("on_match");

  await selectStage("privacy-identity-policy", "on_interview_passed");
  // Optimistic: the chosen stage shows before any server round trip, and
  // the write is a fetcher — the router never navigates.
  expect(select.value).toBe("on_interview_passed");
  expect(router.state.navigation.state).toBe("idle");

  await flush();
  // Exactly ONE POST, dispatched by the change itself — no confirm step
  // ever stood between the change and the write.
  expect(received).toEqual([
    { _action: "set-disclosure-policy", subject: "identity", policy: "on_interview_passed" },
  ]);
  expect(toasts(jaSettings.privacy.consentSaved)).toHaveLength(1);
});

it("posts subject=email through the same select interaction", async () => {
  await mount();
  responses.push({ ok: true, surface: "identity" });

  const select = byTestId("privacy-email-policy") as HTMLSelectElement;
  expect(select.value).toBe("on_scheduling");
  await selectStage("privacy-email-policy", "private");
  expect(select.value).toBe("private");

  await flush();
  expect(received).toEqual([
    { _action: "set-disclosure-policy", subject: "email", policy: "private" },
  ]);
  expect(toasts(jaSettings.privacy.consentSaved)).toHaveLength(1);
});

const MATERIAL: LoaderData["materialsSummary"][number] = {
  materialId: "3a411111-1111-4111-8111-111111111111",
  label: "Resume.pdf",
  kind: "file_document",
  policy: "on_interview_passed",
  openOrganizationCount: 0,
  openOrganizations: [],
  thumbnailUrl: null,
  hasFile: true,
};

/** React's controlled select: set the value, then dispatch the change React listens for. */
async function selectStage(testId: string, value: string): Promise<void> {
  const select = byTestId(testId) as HTMLSelectElement;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("immediately updates the material select and sends set-material-policy via fetcher without confirmation", async () => {
  await mount({ materialsSummary: [MATERIAL] });
  responses.push({ ok: true, surface: "identity" });
  const select = byTestId(`privacy-material-policy-${MATERIAL.materialId}`) as HTMLSelectElement;
  expect(select.value).toBe("on_interview_passed");
  // No confirm furniture and no no-JS button exist on the hydrated row.
  expect(container.querySelector("[data-testid='privacy-material-preview-toggle-']")).toBeNull();
  expect(container.querySelectorAll("noscript button")).toHaveLength(0);

  await selectStage(`privacy-material-policy-${MATERIAL.materialId}`, "on_scheduling");
  // Optimistic: the chosen stage shows before any server round trip.
  expect(select.value).toBe("on_scheduling");
  // A fetcher submission, never a navigation.
  expect(router.state.navigation.state).toBe("idle");
  await flush();

  expect(received).toEqual([
    { _action: "set-material-policy", sourceId: MATERIAL.materialId, policy: "on_scheduling" },
  ]);
  expect(router.state.location.pathname).toBe("/privacy");
  expect(toasts(jaSettings.privacy.consentSaved)).toHaveLength(1);
  expect(container.querySelector("[data-testid='identity-error']")).toBeNull();
});

it("shows typed material 400 server text in the section 1 banner without a toast", async () => {
  await mount({ materialsSummary: [MATERIAL] });
  responses.push(
    data({ error: "The material could not be found.", surface: "identity" }, { status: 400 }),
  );
  await selectStage(`privacy-material-policy-${MATERIAL.materialId}`, "private");
  await flush();
  expect(received).toHaveLength(1);
  expect(byTestId("identity-error").textContent).toBe("The material could not be found.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("toggles only the preview on material name clicks without submitting", async () => {
  await mount({ materialsSummary: [MATERIAL] });
  const toggle = byTestId(`privacy-material-preview-toggle-${MATERIAL.materialId}`);
  const preview = byTestId(`privacy-material-preview-${MATERIAL.materialId}`);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(preview.getAttribute("data-state")).toBe("closed");

  await click(`privacy-material-preview-toggle-${MATERIAL.materialId}`);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(preview.getAttribute("data-state")).toBe("open");
  expect(byTestId(`privacy-material-open-${MATERIAL.materialId}`).getAttribute("href")).toBe(
    `/profile/materials/${MATERIAL.materialId}/file`,
  );
  expect(byTestId(`privacy-material-download-${MATERIAL.materialId}`).getAttribute("href")).toBe(
    `/profile/materials/${MATERIAL.materialId}/file?download=1`,
  );

  await click(`privacy-material-preview-toggle-${MATERIAL.materialId}`);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  // Opening a preview is not a save: nothing reached the action.
  expect(received).toHaveLength(0);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

async function mountGuarded(
  serverAction: () => Promise<unknown>,
  overrides: Partial<LoaderData> = {},
): Promise<void> {
  received = [];
  function Boundary() {
    return <RouteErrorContent error={useRouteError()} homeHref="/" />;
  }
  router = createMemoryRouter(
    [
      {
        path: "/privacy",
        loader: (): LoaderData => ({ ...EMPTY, ...overrides }),
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              return serverAction();
            },
          } as unknown as Parameters<typeof clientAction>[0]),
        HydrateFallback: () => null,
        ErrorBoundary: Boundary,
        Component: Host,
      },
      {
        path: "/api/organizations",
        loader: () => ({ hits: [{ id: "org-1", name: "Company A" }] }),
      },
    ],
    { initialEntries: ["/privacy"] },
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
  await flush();
}

it("retains the choice on interruption, shows one page-level send-failed alert without home or section errors and retries the same policy until answered", async () => {
  let failing = false;
  let held: Promise<unknown> | null = null;
  let surface = "refusals";
  await mountGuarded(
    async () => {
      if (failing) throw new TypeError("Failed to fetch");
      await held;
      return { ok: true, surface };
    },
    {
      refusals: [
        {
          id: "ref-7",
          companyName: "Hoge",
          officialName: null,
          suggestions: [{ organizationId: "org-a", officialName: "Hoge Inc." }],
        },
      ],
    },
  );
  // An earlier hand's send lands first; its press is forgotten once the
  // rail idles, so no later send can spin it (D-363).
  await click("refusals-suggest-yes-ref-7-org-a");
  await flush();
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  received = [];
  failing = true;
  surface = "identity";

  await selectStage("privacy-identity-policy", "on_interview_passed");
  await flush();

  // The face is still mounted: no boundary, the page's one Banner at the top.
  expect(container.textContent).not.toContain("ホームへ戻る");
  const banners = container.querySelectorAll("[data-testid='send-failed']");
  expect(banners).toHaveLength(1);
  const banner = banners[0] as HTMLElement;
  expect(banner.getAttribute("role")).toBe("alert");
  expect(banner.textContent).toContain(jaCommon.error.sendFailed);
  expect(
    banner.compareDocumentPosition(byTestId("privacy-section-materials")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);
  for (const seat of ["identity-error", "consent-error", "refusals-error"]) {
    expect(container.querySelector(`[data-testid='${seat}']`), seat).toBeNull();
  }
  expect((byTestId("privacy-identity-policy") as HTMLSelectElement).value).toBe(
    "on_interview_passed",
  );
  expect(received).toHaveLength(1);

  // The line is back: the Banner's retry sends the same row again. While it
  // is on its way the Banner's hand alone spins — no hand's press outlives
  // the rail's idle — and every hand stays disabled (D-363).
  failing = false;
  const resend = deferred();
  held = resend.promise;
  await click("send-failed-retry");
  expect(
    Array.from(container.querySelectorAll("[aria-busy='true']")).map((node) =>
      node.getAttribute("data-testid"),
    ),
  ).toEqual(["send-failed-retry"]);
  expect(unpressable(byTestId("privacy-identity-policy") as HTMLSelectElement)).toBe(true);
  expect(unpressable(byTestId("refusals-suggest-yes-ref-7-org-a") as HTMLButtonElement)).toBe(true);
  resend.resolve(undefined);
  await flush();
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(received[0]);
  expect(received[1]).toEqual({
    _action: "set-disclosure-policy",
    subject: "identity",
    policy: "on_interview_passed",
  });
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(toasts(jaSettings.privacy.consentSaved)).toHaveLength(1);
});

it("retries the submitted company after the input clears and dismisses the banner on success", async () => {
  let failing = true;
  await mountGuarded(async () => {
    if (failing) throw new TypeError("Failed to fetch");
    return { ok: true, surface: "refusals" };
  });
  await setInputValue(inputByTestId(container, "refusals-picker-input"), "Company A");
  await settlePickerOption(0);
  await click("refusals-picker-option-0");
  await click("refusals-add");
  await flush();

  expect(received).toEqual([{ _action: "add-refusal", refusedOrgId: "org-1" }]);
  // The hand emptied its own field as it sent; the cut-off send is the Banner's.
  expect(inputByTestId(container, "refusals-picker-input").value).toBe("");
  expect(byTestId("send-failed").textContent).toContain(jaCommon.error.sendFailed);

  failing = false;
  await click("send-failed-retry");
  await flush();
  expect(received).toEqual([
    { _action: "add-refusal", refusedOrgId: "org-1" },
    { _action: "add-refusal", refusedOrgId: "org-1" },
  ]);
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(container.querySelector("[data-testid='refusals-error']")).toBeNull();
  expect(toasts(jaSettings.privacy.refusalsSaved)).toHaveLength(1);
});
