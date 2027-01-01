// @vitest-environment jsdom
import { FULL_OFFICE_FREQUENCY } from "@matchwire/schema";
import type {
  OnboardingStepEvent,
  onboardingStepsPoint,
  WebFragmentProps,
} from "@matchwire/edition";
import { act, useEffect } from "react";
import { OnboardingSteps, useOnboardingStep } from "../components/onboarding-steps";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  Outlet,
  RouterProvider,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { RouteErrorContent } from "../components/shell/route-error";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import jaConditions from "../locales/ja/conditions.json";
import jaProfile from "../locales/ja/profile.json";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { clearLastSend, readLastSend } from "../lib/transport-failure";
import { inputByTestId, setInputValue } from "../testing/ime-interaction-test-utils";
import { clientAction as frameCountClientAction } from "./api-job-frame-count";
import type { Route } from "./+types/conditions";
import ConditionsPanel, { clientAction } from "./conditions";
import { toastWords } from "../testing/toast-words";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const BASE_PROFILE: LoaderData["profile"] = {
  mobility: null,
  sideJobDesire: null,
  desiredOccupations: [],
  desiredLocations: ["JP"],
  desiredSalaryRows: [],
  desiredOfficeFrequency: FULL_OFFICE_FREQUENCY,
  desiredEmploymentTypes: [],
  currentSalary: null,
};

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let serverVersion: number;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
/** JSON bodies the debounced frame-count fetcher posted to `/api/job-frame-count`. */
let countedFrames: unknown[];
/**
 * What the count's server does next, oldest first: answer, or throw (the
 * dropped line, a verdict). Empty = the settled default.
 */
let countResponses: Array<() => unknown>;
const cutLine = (): never => {
  throw new TypeError("Failed to fetch");
};
/** How many times the shell's loader ran — a read behind a recount would show here. */
let shellLoads: number;

const observe = vi.fn<(event: OnboardingStepEvent) => void>();
function Fragment({ subscribe }: WebFragmentProps<typeof onboardingStepsPoint>) {
  useEffect(() => subscribe(observe), [subscribe]);
  return null;
}
function Arrival() {
  useOnboardingStep("ready");
  return null;
}
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return { "onboarding.steps": Fragment };
  },
}));

function Host() {
  const loaderData = useLoaderData() as LoaderData;
  return <ConditionsPanel {...({ loaderData } as unknown as Route.ComponentProps)} />;
}

/** The shell's boundary, standing by to prove a cut-off send never reaches it (D-248). */
function Boundary() {
  return <RouteErrorContent error={useRouteError()} homeHref="/" />;
}

/** A response the test settles later — resolved with the verdict, or rejected as a cut-off line. */
function deferred(): {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mount(
  overrides: Partial<LoaderData> = {},
  { onboarded = true }: { onboarded?: boolean } = {},
): Promise<void> {
  serverVersion = 1;
  received = [];
  responses = [];
  countedFrames = [];
  countResponses = [];
  shellLoads = 0;
  router = createMemoryRouter(
    [
      {
        path: "/api/job-frame-count",
        // The framework's seat, as for the page below: the count route's
        // REAL `clientAction` over a `serverAction` the test answers.
        action: ({ request, params, context }) =>
          frameCountClientAction({
            request,
            params,
            context,
            serverAction: async () => {
              countedFrames.push(await request.json());
              const next = countResponses.shift();
              return next === undefined ? { total: 1, byCurrency: [], newLast7Days: 0 } : next();
            },
          } as unknown as Parameters<typeof frameCountClientAction>[0]),
      },
      {
        // The candidate-shell loader bridge decides `onboarded`; without
        // the parent route the page falls back to the settled (true) view.
        id: "layouts/candidate-shell",
        path: "/",
        loader: () => {
          shellLoads += 1;
          return { shell: { name: "Minato Aizawa", onboarded } };
        },
        HydrateFallback: () => null,
        element: onboarded ? (
          <Outlet />
        ) : (
          <OnboardingSteps flow="candidate">
            <Outlet />
          </OnboardingSteps>
        ),
        children: [
          { path: "ready", Component: Arrival },
          {
            path: "conditions",
            loader: (): LoaderData => ({
              metaTitle: "Terms — matchwire",
              version: serverVersion,
              profile: BASE_PROFILE,
              verification: {},
              privateConditionRows: [],
              initialCount: { total: 15, byCurrency: [], newLast7Days: 0 },
              ...overrides,
            }),
            // The framework's seat: the route's REAL `clientAction` over a
            // `serverAction` the test answers — or cuts off (a rejected
            // promise is the dropped line).
            action: ({ request, params, context }) =>
              clientAction({
                request,
                params,
                context,
                serverAction: async () => {
                  received.push(Object.fromEntries((await request.formData()).entries()));
                  return (
                    (await responses.shift()) ?? {
                      ok: true,
                      saved: "conditions",
                      version: serverVersion,
                    }
                  );
                },
              } as unknown as Parameters<typeof clientAction>[0]),
            HydrateFallback: () => null,
            ErrorBoundary: Boundary,
            Component: Host,
          },
        ],
      },
    ],
    { initialEntries: ["/conditions"] },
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

afterEach(() => {
  observe.mockClear();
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

/** Pick an option on a controlled `<select>` through the native setter + change. */
async function chooseSelect(testId: string, value: string): Promise<void> {
  const select = byTestId(testId) as HTMLSelectElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/**
 * Explicitly select the current-salary currency. The ja fixture defaults to
 * JPY, but choosing it again with the amount still empty dispatches nothing,
 * so tests can keep making the currency premise explicit before typing.
 */
async function chooseCurrentCurrency(value: string): Promise<void> {
  await chooseSelect("conditions-current-salary-currency", value);
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

function savedToasts(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => toastWords(node).includes(jaConditions.save.toastTitle),
  );
}

function expectStaleSaveConflict() {
  expect(received[0]).toMatchObject({ _action: "save-conditions", expectedVersion: "1" });
  const banner = container.querySelector("[data-testid='conditions-error']");
  expect(banner?.textContent).toBe(jaProfile.save.conflict);
}

it("refreshes the version on conflict and successfully saves the next edit", async () => {
  await mount();
  const amount = inputByTestId(container, "conditions-current-salary-amount");
  // Keep the currency premise explicit before editing the amount.
  await chooseCurrentCurrency("JPY");

  // Another tab advanced the document AFTER this page loaded version 1.
  serverVersion = 5;
  responses.push(data({ error: jaProfile.save.conflict, conflict: true }, { status: 409 }));
  await setInputValue(amount, "8000000");
  await flush();

  // The stale save carried the page version and hit the deterministic 409.
  expectStaleSaveConflict();
  // The typed value survives the conflict.
  expect(amount.value).toBe("8000000");

  // Re-editing saves with the REVALIDATED version — no manual reload.
  responses.push({ ok: true, saved: "conditions", version: 6 });
  await setInputValue(amount, "9000000");
  await flush();
  expect(received[1]).toMatchObject({ _action: "save-conditions", expectedVersion: "5" });
  expect(JSON.parse(String(received[1]?.fields))).toEqual({
    currentSalary: { currency: "JPY", amount: 9000000, provenance: "provided" },
  });
  // The success replaces the error response, so the banner clears.
  expect(container.querySelector("[data-testid='conditions-error']")).toBeNull();
  expect(amount.value).toBe("9000000");
});

it("retains the version without revalidation for unmarked errors", async () => {
  await mount();
  const amount = inputByTestId(container, "conditions-current-salary-amount");
  await chooseCurrentCurrency("JPY");

  serverVersion = 5;
  responses.push(data({ error: "Request failed" }, { status: 400 }));
  await setInputValue(amount, "8000000");
  await flush();

  responses.push({ ok: true, saved: "conditions", version: 2 });
  await setInputValue(amount, "9000000");
  await flush();
  // Without the marker no revalidation ran: the next save still holds 1.
  expect(received[1]).toMatchObject({ _action: "save-conditions", expectedVersion: "1" });
});

it.each([19, 20])(
  "respects the search limit with %i preferred occupations after loading",
  async (count) => {
    const desiredOccupations = Array.from({ length: count }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      name: `Occupation ${i}`,
    }));
    await mount({ profile: { ...BASE_PROFILE, desiredOccupations } });
    expect(inputByTestId(container, "conditions-occupations-input").disabled).toBe(count === 20);
  },
);

it("shows office frequency under work style", async () => {
  await mount();
  const section = byTestId("conditions-section-workstyle");
  expect(section.querySelector("[data-testid='conditions-workstyle']")).not.toBeNull();
});

it("adds conditions without navigation, toasts once on success and shows typed 400 in the section banner", async () => {
  await mount({ profile: { ...BASE_PROFILE, mobility: "open_to_move" } });
  const locationKey = router.state.location.key;
  const input = inputByTestId(container, "private-conditions-input");

  responses.push({ ok: true, saved: "privateConditionAdded" });
  await setInputValue(input, "Prefer remote work on Wednesdays");
  await click("private-conditions-add");
  await flush();

  expect(received[0]).toEqual({
    _action: "add-private-condition",
    input: "Prefer remote work on Wednesdays",
  });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  // Exactly one completion toast, on the page-wide dedupe key — the title
  // alone: no second line forecasts when the change takes effect.
  expect(savedToasts()).toHaveLength(1);
  expect(toastWords(savedToasts()[0])).toBe(jaConditions.save.toastTitle);
  expect(toastWords(savedToasts()[0])).not.toContain("次の検討");
  // The input clears for the next condition.
  expect((byTestId("private-conditions-input") as HTMLInputElement).value).toBe("");

  // A typed 400 lands in the SECTION's own banner; the shared rail stays untouched.
  responses.push(data({ error: "Request failed" }, { status: 400 }));
  await setInputValue(inputByTestId(container, "private-conditions-input"), "Something");
  await click("private-conditions-add");
  await flush();
  await flush();

  const banner = container.querySelector("[data-testid='private-conditions-error']");
  expect(banner?.textContent).toBe("Request failed");
  expect(container.querySelector("[data-testid='conditions-error']")).toBeNull();
});

it("toasts on deletion and restores the snapshot on undo without an LLM call", async () => {
  await mount({
    privateConditionRows: [
      {
        id: "row-1",
        text: "Decline jobs without full remote work",
        classification: "auto",
        enabled: true,
      },
    ],
  });

  const snapshot = {
    text: "Decline jobs without full remote work",
    position: 0,
    classification: "auto",
    enabled: true,
    rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none", "hybrid"] }] },
  };
  responses.push({ ok: true, saved: "privateConditionDeleted", snapshot });
  await click("private-condition-delete");
  await flush();

  expect(received[0]).toEqual({ _action: "delete-private-condition", rowId: "row-1" });
  // Optimistic hide: the row leaves the list before revalidation.
  expect(container.querySelectorAll("[data-testid='private-condition-row']")).toHaveLength(0);
  const deletedToast = Array.from(container.querySelectorAll("[data-testid='toast']")).find(
    (node) => node.textContent?.includes("削除しました"),
  );
  expect(deletedToast).toBeDefined();

  // Undo resubmits the CLASSIFIED snapshot — no re-classification anywhere in the round trip.
  responses.push({ ok: true, saved: "privateConditionRestored" });
  const undoButton = Array.from(container.querySelectorAll("button")).find(
    (node) => node.textContent === "取り消す",
  );
  expect(undoButton).toBeDefined();
  await act(async () => {
    undoButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flush();
  expect(received[1]).toMatchObject({ _action: "restore-private-condition" });
  expect(JSON.parse(String(received[1]?.snapshot))).toEqual(snapshot);
});

it("submits toggle for automatic rows and toasts once", async () => {
  await mount({
    privateConditionRows: [
      {
        id: "row-1",
        text: "Decline jobs without full remote work",
        classification: "auto",
        enabled: true,
      },
    ],
  });

  responses.push({ ok: true, saved: "privateConditionToggled" });
  await click("private-condition-switch");
  await flush();

  expect(received[0]).toEqual({
    _action: "toggle-private-condition",
    rowId: "row-1",
    enabled: "0",
  });
  expect(savedToasts()).toHaveLength(1);
});

it("retains focus on the activated switch while disabling all switches until completion", async () => {
  await mount({
    privateConditionRows: [
      {
        id: "row-1",
        text: "Decline jobs without full remote work",
        classification: "auto",
        enabled: true,
      },
      {
        id: "row-2",
        text: "Decline pay below 6 million yen a year",
        classification: "auto",
        enabled: true,
      },
    ],
  });
  const switches = () =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-testid='private-condition-switch']"),
    );
  const [pressed, other] = switches();
  if (pressed === undefined || other === undefined) throw new Error("switches missing");

  const answer = deferred();
  responses.push(answer.promise);
  pressed.focus();
  await act(async () => pressed.click());
  await flush();

  expect(pressed.hasAttribute("disabled")).toBe(false);
  expect(pressed.getAttribute("aria-disabled")).toBe("true");
  expect(pressed.getAttribute("aria-busy")).toBe("true");
  expect(document.activeElement).toBe(pressed);
  expect(other.disabled).toBe(true);
  expect(other.hasAttribute("aria-busy")).toBe(false);
  // A second press while the send is out sends nothing.
  await act(async () => pressed.click());
  expect(received).toHaveLength(1);

  await act(async () => answer.resolve({ ok: true, saved: "privateConditionToggled" }));
  await flush();
  expect(switches()).toEqual([pressed, other]);
  for (const element of switches()) {
    expect(element.disabled).toBe(false);
    expect(element.hasAttribute("aria-disabled")).toBe(false);
    expect(element.hasAttribute("aria-busy")).toBe(false);
  }
  expect(document.activeElement).toBe(pressed);
});

it("saves employment types in display order and explains why the final chip cannot be removed", async () => {
  // BASE_PROFILE has no stored list, so the editor seeds full-time employee selected
  // (the dominant default) — the first toggle ADDS to it.
  await mount();
  expect((byTestId("conditions-employment-FULL_TIME") as HTMLInputElement).checked).toBe(true);
  responses.push({ ok: true, saved: "conditions", version: 2 });
  await click("conditions-employment-TEMPORARY");
  await flush();
  expect(received[0]).toMatchObject({ _action: "save-conditions", expectedVersion: "1" });
  // Normalized to the display order (FULL_TIME → TEMPORARY), not click order.
  expect(JSON.parse(String(received[0]?.fields))).toEqual({
    desiredEmploymentTypes: ["FULL_TIME", "TEMPORARY"],
  });

  responses.push({ ok: true, saved: "conditions", version: 3 });
  await click("conditions-employment-FULL_TIME");
  await flush();
  expect(JSON.parse(String(received[1]?.fields))).toEqual({
    desiredEmploymentTypes: ["TEMPORARY"],
  });
  expect((byTestId("conditions-employment-FULL_TIME") as HTMLInputElement).checked).toBe(false);
  expect((byTestId("conditions-employment-TEMPORARY") as HTMLInputElement).checked).toBe(true);

  // Removing the LAST chip is refused on the client (min(1) — the reversal
  // of the retired "clear to []" path): nothing is saved, the chip stays
  // selected, and the inline reason explains the refusal.
  await click("conditions-employment-TEMPORARY");
  await flush();
  expect(received).toHaveLength(2);
  expect((byTestId("conditions-employment-TEMPORARY") as HTMLInputElement).checked).toBe(true);
  expect(byTestId("conditions-employment-min-note").textContent).toContain(
    "希望する雇用形態は1つ以上必要です",
  );

  // The next successful toggle clears the refusal note.
  responses.push({ ok: true, saved: "conditions", version: 4 });
  await click("conditions-employment-FULL_TIME");
  await flush();
  expect(JSON.parse(String(received[2]?.fields))).toEqual({
    desiredEmploymentTypes: ["FULL_TIME", "TEMPORARY"],
  });
  expect(container.querySelector('[data-testid="conditions-employment-min-note"]')).toBeNull();
});

it("schedules a recount with five keys including employmentTypes at /api/job-frame-count", async () => {
  await mount();
  responses.push({ ok: true, saved: "conditions", version: 2 });
  await click("conditions-employment-TEMPORARY");
  await flush();
  // Past the debounce: the fetcher posts the frame derived from the edited values.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await flush();
  expect(countedFrames).toEqual([
    {
      occupations: [],
      locations: ["JP"],
      salaryRows: [],
      officeModes: { none: true, hybrid: true, full: true },
      employmentTypes: ["FULL_TIME", "TEMPORARY"],
    },
  ]);
});

it("excludes unsaved default full-time employment by submitting an empty employmentTypes array", async () => {
  await mount({ profile: { ...BASE_PROFILE, desiredLocations: [] } });
  expect((byTestId("conditions-employment-FULL_TIME") as HTMLInputElement).checked).toBe(true);
  responses.push({ ok: true, saved: "conditions", version: 2 });
  await chooseSelect("conditions-locations-country", "JP");
  await chooseSelect("conditions-locations-region", "JP-13");
  await flush();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await flush();
  expect(countedFrames.at(-1)).toMatchObject({ locations: ["JP-13"], employmentTypes: [] });
});

function expectSalarySubsection() {
  expect(byTestId("conditions-locations-chip-JP-13")).toBeDefined();
  expect(byTestId("conditions-salary")).toBeDefined();
  expect(byTestId("conditions-salary-row-JPY")).toBeDefined();
}

it("explains why the final location cannot be removed and starts with no chips when unset", async () => {
  // BASE_PROFILE stores exactly one location — removing it is the refused
  // 1→0 transition (min(1) — the reversal of the retired "clear to []"
  // path): nothing is saved, the chip stays, and the inline reason explains.
  await mount();
  await click("conditions-locations-remove-JP");
  await flush();
  expect(received).toHaveLength(0);
  expect(byTestId("conditions-locations-chip-JP")).toBeDefined();
  expect(byTestId("conditions-locations-min-note").textContent).toContain(
    "希望勤務地は1つ以上必要です",
  );

  await act(async () => {
    root.unmount();
  });
  container.remove();
  await mount({ profile: { ...BASE_PROFILE, desiredLocations: [] } });
  expect(container.querySelector("[data-testid^='conditions-locations-chip-']")).toBeNull();
  expect(container.querySelector('[data-testid="conditions-salary"]')).toBeNull();
  expect(container.querySelector('[data-testid="conditions-locations-min-note"]')).toBeNull();

  // The first location (0→1) brings the subsection into existence, with the
  // single derived currency collapsed into one JPY row.
  await chooseSelect("conditions-locations-country", "JP");
  await chooseSelect("conditions-locations-region", "JP-13");
  expectSalarySubsection();
});

it("updates the onboarding footer as soon as a location is added without waiting for save", async () => {
  await mount({ profile: { ...BASE_PROFILE, desiredLocations: [] } }, { onboarded: false });
  expect(byTestId("onboarding-conditions-skip")).toBeDefined();
  expect(byTestId("onboarding-conditions-skip-note")).toBeDefined();
  expect(container.querySelector('[data-testid="onboarding-conditions-next"]')).toBeNull();
  expect(container.querySelector('[data-testid="onboarding-conditions-note"]')).toBeNull();
  expect(byTestId("onboarding-conditions-skip").getAttribute("href")).toBe("/ready");

  // 0→1: the arm flips on the edit state, before the fetcher round-trip.
  await chooseSelect("conditions-locations-country", "JP");
  await chooseSelect("conditions-locations-region", "JP-13");
  expect(byTestId("conditions-locations-chip-JP-13")).toBeDefined();
  expect(byTestId("onboarding-conditions-next")).toBeDefined();
  expect(byTestId("onboarding-conditions-note")).toBeDefined();
  expect(container.querySelector('[data-testid="onboarding-conditions-skip"]')).toBeNull();
  expect(container.querySelector('[data-testid="onboarding-conditions-skip-note"]')).toBeNull();
  expect(byTestId("onboarding-conditions-next").getAttribute("href")).toBe("/ready");
  // The save has not necessarily returned yet — the arm must not wait for it.
  await flush();
  expect(byTestId("onboarding-conditions-next")).toBeDefined();
});

it("leaves location conflicts unresolved when only mobility is saved", async () => {
  await mount({ profile: { ...BASE_PROFILE, desiredLocations: [] } }, { onboarded: false });
  serverVersion = 5;
  responses.push(data({ error: jaProfile.save.conflict, conflict: true }, { status: 409 }));
  await chooseSelect("conditions-locations-country", "JP");
  await chooseSelect("conditions-locations-region", "JP-13");
  await flush();
  expectStaleSaveConflict();
  responses.push({ ok: true, saved: "intent", version: 6 });
  await click("conditions-mobility-open_to_move");
  await flush();
  expect(received[1]).toMatchObject({ _action: "save-intent", expectedVersion: "5" });
  await click("onboarding-conditions-next");
  await flush();
  expect(observe).toHaveBeenCalledWith({
    event: "onboarding_step_exit",
    realm: "candidate",
    flow: "candidate",
    step: "conditions",
    arrival: "ready",
    action: "next",
    version: null,
  });
});

it("disables chips without writes for not_looking and restores selections on reactivation", async () => {
  await mount({
    profile: { ...BASE_PROFILE, mobility: "not_looking", desiredEmploymentTypes: ["CONTRACTOR"] },
  });
  const contractor = byTestId("conditions-employment-CONTRACTOR") as HTMLInputElement;
  expect(unpressable(contractor)).toBe(true);
  expect(contractor.checked).toBe(true);
  expect(byTestId("conditions-employment-unused-note")).toBeDefined();

  // A click on a disabled chip dispatches nothing.
  await click("conditions-employment-FULL_TIME");
  await flush();
  expect(received).toHaveLength(0);

  // Raising the EDITED mobility re-enables the group with the kept selection.
  await click("conditions-mobility-open_to_move");
  await flush();
  expect(unpressable(contractor)).toBe(false);
  expect(contractor.checked).toBe(true);
  expect(container.querySelector("[data-testid='conditions-employment-unused-note']")).toBeNull();
});

it("keeps the side job option and saves sideJobDesire=open even without job-change interest", async () => {
  await mount();
  const select = byTestId("conditions-side-job") as HTMLSelectElement;
  const openOption = (): HTMLOptionElement => {
    const option = Array.from(select.options).find((entry) => entry.value === "open");
    if (option === undefined) throw new Error("open option missing");
    return option;
  };
  expect(openOption().textContent).toBe("副業に前向き");

  // Picking not_looking autosaves the mobility; the side-job option keeps its
  // own name — the job-change axis is a separate row and never renames it.
  await click("conditions-mobility-not_looking");
  await flush();
  expect(received[0]).toMatchObject({ _action: "save-intent", mobility: "not_looking" });
  expect(openOption().textContent).toBe("副業に前向き");

  // Choosing the option stores the two-valued vocabulary: the label is the
  // state's name, never a third stored value.
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(select, "open");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(received[1]).toMatchObject({ _action: "save-intent", sideJobDesire: "open" });
  expect(select.value).toBe("open");

  // Raising the mobility leaves the same stored choice with the same name.
  await click("conditions-mobility-open_to_move");
  await flush();
  expect(openOption().textContent).toBe("副業に前向き");
  expect(select.value).toBe("open");
});

it("retains edits and queued saves after network failure, retries the original body and drains the queue with one toast", async () => {
  await mount();
  // The toast store is module-level: close what earlier cases left, so the
  // counts below are this case's own.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  expect(savedToasts()).toHaveLength(0);
  const amount = inputByTestId(container, "conditions-current-salary-amount");
  await chooseCurrentCurrency("JPY");

  // Dispatch #1 leaves and hangs on the line.
  const inFlight = deferred();
  responses.push(inFlight.promise);
  await setInputValue(amount, "6000000");
  expect(received).toHaveLength(1);
  // Edited while #1 is in flight: queued behind it, never aborting it.
  await setInputValue(amount, "7000000");
  expect(received).toHaveLength(1);

  // The line drops before the verdict.
  inFlight.reject(new TypeError("Failed to fetch"));
  await flush();
  expect(received).toHaveLength(1);
  expect(container.textContent).not.toContain("ホームへ戻る");
  const banners = container.querySelectorAll("[data-testid='send-failed']");
  expect(banners).toHaveLength(1);
  const banner = banners[0] as HTMLElement;
  expect(banner.getAttribute("role")).toBe("alert");
  expect(banner.textContent).toContain(jaCommon.error.sendFailed);
  // In the page's own error seat, above the editor grid.
  expect(banner.parentElement).toBe(byTestId("conditions-panel"));
  expect(container.querySelector("[data-testid='conditions-error']")).toBeNull();
  expect(amount.value).toBe("7000000");
  expect(savedToasts()).toHaveLength(0);

  // The line is back: the Banner resends #1 as sent, and its ok answer
  // drains the queued edit as #3 with the fresh version. While the resend is
  // out the retry is the queue's pressed hand (D-360): disabled and busy.
  const resend = deferred();
  responses.push(resend.promise);
  responses.push({ ok: true, saved: "conditions", version: 3 });
  await click("send-failed-retry");
  const retry = byTestId("send-failed-retry") as HTMLButtonElement;
  expect(unpressable(retry)).toBe(true);
  expect(retry.getAttribute("aria-busy")).toBe("true");
  expect(received).toHaveLength(2);
  resend.resolve({ ok: true, saved: "conditions", version: 2 });
  await flush();
  await flush();
  expect(received).toHaveLength(3);
  expect(received[1]).toEqual(received[0]);
  expect(received[0]).toMatchObject({ _action: "save-conditions", expectedVersion: "1" });
  expect(JSON.parse(String(received[0]?.fields))).toEqual({
    currentSalary: { currency: "JPY", amount: 6000000, provenance: "provided" },
  });
  expect(received[2]).toMatchObject({ _action: "save-conditions", expectedVersion: "2" });
  expect(JSON.parse(String(received[2]?.fields))).toEqual({
    currentSalary: { currency: "JPY", amount: 7000000, provenance: "provided" },
  });
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(savedToasts()).toHaveLength(1);
  expect(amount.value).toBe("7000000");
});

it("combines failed and queued saves with a new edit without stale overwrites", async () => {
  await mount();
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  const amount = inputByTestId(container, "conditions-current-salary-amount");
  await chooseCurrentCurrency("JPY");

  const inFlight = deferred();
  responses.push(inFlight.promise);
  await setInputValue(amount, "6000000");
  await setInputValue(amount, "7000000");
  inFlight.reject(new TypeError("Failed to fetch"));
  await flush();
  expect(received).toHaveLength(1);
  expect(container.querySelector("[data-testid='send-failed']")).not.toBeNull();

  // No retry: the next edit of the same field goes out at once, carrying
  // the cut-off body and the queue under its own value — one send, and
  // nothing drains over it afterwards.
  responses.push({ ok: true, saved: "conditions", version: 2 });
  await setInputValue(amount, "8000000");
  await flush();
  await flush();
  expect(received).toHaveLength(2);
  expect(received[1]).toMatchObject({ _action: "save-conditions", expectedVersion: "1" });
  expect(JSON.parse(String(received[1]?.fields))).toEqual({
    currentSalary: { currency: "JPY", amount: 8000000, provenance: "provided" },
  });
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(amount.value).toBe("8000000");
  expect(savedToasts()).toHaveLength(1);
});

it("resubmits failed conditions from the queue after a successful mobility change", async () => {
  await mount();
  const amount = inputByTestId(container, "conditions-current-salary-amount");
  await chooseCurrentCurrency("JPY");
  const inFlight = deferred();
  responses.push(inFlight.promise);
  await setInputValue(amount, "6000000");
  inFlight.reject(new TypeError("Failed to fetch"));
  await flush();
  expect(received).toHaveLength(1);

  responses.push({ ok: true, saved: "intent", version: 2 });
  responses.push({ ok: true, saved: "conditions", version: 3 });
  await click("conditions-mobility-not_looking");
  await flush();
  await flush();
  expect(received).toHaveLength(3);
  expect(received[1]).toMatchObject({ _action: "save-intent", mobility: "not_looking" });
  expect(received[2]).toMatchObject({ _action: "save-conditions", expectedVersion: "2" });
  expect(JSON.parse(String(received[2]?.fields))).toEqual({
    currentSalary: { currency: "JPY", amount: 6000000, provenance: "provided" },
  });
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
});

/** Past the 300ms debounce, and the router's handling of the count's answer. */
async function recountSettled(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await flush();
}

const USD_JOBS: LoaderData["initialCount"] = {
  total: 15,
  byCurrency: [{ currency: "USD", count: 2, applied: "no_row", bandSatisfied: 0 }],
  newLast7Days: 0,
};
const suggestion = () => container.querySelector("[data-testid='conditions-salary-suggest-USD']");

it("keeps the page, suggestions and saving available after a failed recount without banners or loader refreshes until the next count", async () => {
  await mount({ initialCount: USD_JOBS });
  expect(suggestion()).not.toBeNull();
  const loadsBefore = shellLoads;

  // The save reaches its verdict; the recount behind it is cut off.
  responses.push({ ok: true, saved: "conditions", version: 2 });
  countResponses.push(cutLine);
  await click("conditions-employment-TEMPORARY");
  await flush();
  const loadsAfterSave = shellLoads;
  await recountSettled();
  expect(countedFrames).toHaveLength(1);
  expect(received).toHaveLength(1);

  expect(byTestId("conditions-panel")).toBeDefined();
  expect(container.textContent).not.toContain("ホームへ戻る");
  expect(suggestion()).not.toBeNull();
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(container.querySelector("[data-testid='conditions-error']")).toBeNull();
  expect(container.textContent).not.toContain(jaCommon.error.readFailed);
  expect(readLastSend()).toBeNull();
  expect((byTestId("conditions-employment-TEMPORARY") as HTMLInputElement).checked).toBe(true);
  // The save's own revalidation is the page's business; the cut-off recount adds no read.
  expect(loadsAfterSave).toBeGreaterThanOrEqual(loadsBefore);
  expect(shellLoads).toBe(loadsAfterSave);

  // The line is back, and this frame has no USD job: the suggestion follows the count that arrived.
  responses.push({ ok: true, saved: "conditions", version: 3 });
  countResponses.push(() => ({ total: 4, byCurrency: [], newLast7Days: 0 }));
  await click("conditions-employment-CONTRACTOR");
  await flush();
  await recountSettled();
  expect(countedFrames).toHaveLength(2);
  expect(suggestion()).toBeNull();
  expect(container.textContent).not.toContain("ホームへ戻る");
});

it("preserves incomplete currency rows through failed recounts", async () => {
  await mount({ initialCount: USD_JOBS });
  await click("conditions-salary-add-USD");
  expect(byTestId("conditions-salary-row-USD")).toBeDefined();
  expect(suggestion()).toBeNull();

  responses.push({ ok: true, saved: "conditions", version: 2 });
  countResponses.push(cutLine);
  await click("conditions-employment-TEMPORARY");
  await flush();
  await recountSettled();
  expect(countedFrames).toHaveLength(1);
  expect(byTestId("conditions-salary-row-USD")).toBeDefined();
  expect((byTestId("conditions-salary-min-USD") as HTMLInputElement).value).toBe("");
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(container.textContent).not.toContain("ホームへ戻る");
});

it("keeps the failed save banner and record unchanged across successful and failed recounts", async () => {
  await mount({ initialCount: USD_JOBS });
  clearLastSend();

  // Save and recount both cut off: the Banner speaks for the save alone.
  responses.push(Promise.reject(new TypeError("Failed to fetch")));
  countResponses.push(cutLine);
  await click("conditions-employment-TEMPORARY");
  await flush();
  expect(container.querySelectorAll("[data-testid='send-failed']")).toHaveLength(1);
  const cutOff = readLastSend();
  expect(cutOff).not.toBeNull();
  await recountSettled();
  expect(countedFrames).toHaveLength(1);
  expect(readLastSend()).toBe(cutOff);
  expect(container.querySelectorAll("[data-testid='send-failed']")).toHaveLength(1);
  expect(container.querySelector("[data-testid='send-failed-retry']")).not.toBeNull();
  expect(suggestion()).not.toBeNull();
  expect((byTestId("conditions-employment-TEMPORARY") as HTMLInputElement).checked).toBe(true);
  expect(container.textContent).not.toContain("ホームへ戻る");

  // The next save is cut off too, and the recount behind it arrives: the
  // Banner still speaks for the save, and the arrived read does not withdraw it.
  responses.push(Promise.reject(new TypeError("Failed to fetch")));
  countResponses.push(() => ({ total: 4, byCurrency: [], newLast7Days: 0 }));
  await click("conditions-employment-CONTRACTOR");
  await flush();
  const cutOffAgain = readLastSend();
  expect(cutOffAgain).not.toBeNull();
  await recountSettled();
  expect(countedFrames).toHaveLength(2);
  expect(suggestion()).toBeNull();
  expect(readLastSend()).toBe(cutOffAgain);
  expect(container.querySelectorAll("[data-testid='send-failed']")).toHaveLength(1);
  clearLastSend();
});

it("routes a rejected recount to the boundary on 401", async () => {
  await mount({ initialCount: USD_JOBS });
  const unauthorized = await thrownRouteError({ error: "unauthorized" }, { status: 401 });
  responses.push({ ok: true, saved: "conditions", version: 2 });
  countResponses.push(() => {
    throw unauthorized;
  });
  await click("conditions-employment-TEMPORARY");
  await flush();
  await recountSettled();
  expect(container.querySelector("[data-testid='conditions-panel']")).toBeNull();
  expect(container.textContent).toContain("ホームへ戻る");
});
