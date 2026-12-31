// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  redirect,
  RouterProvider,
  useActionData,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { settle } from "../components/kept-read.test-helper";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/job-new";
import { RouteErrorContent } from "../components/shell/route-error";
import jaCommon from "../locales/ja/common.json";
import JobNewPage, { clientAction } from "./job-new";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "00000000-0000-4000-8000-000000000099";

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let created: Array<Record<string, unknown>>;

function Host() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  return <JobNewPage {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />;
}

/** The shell's boundary face — what a cut-off write would land on without the route's `clientAction`. */
function Boundary() {
  return <RouteErrorContent error={useRouteError()} homeHref="/org" />;
}

/** While true every POST is cut off before the server, as a dropped line throws. */
let transportDown = false;
/**
 * When set, each duplicate send waits here for its answer, so the in-flight
 * face is read between the press and the verdict.
 */
let duplicateAnswers: Array<(answer: unknown) => void> | null = null;
const SOURCE_ID = "00000000-0000-4000-8000-000000000042";

async function mount(): Promise<void> {
  created = [];
  transportDown = false;
  duplicateAnswers = null;
  router = createMemoryRouter(
    [
      {
        path: "/jobs/new",
        loader: () => ({
          metaTitle: "New job — matchwire",
          organizationName: "Harukawa",
          companyIntro: null,
          memberOptions: [
            { personId: "00000000-0000-4000-8000-000000000001", name: "Hajime Hoshino" },
          ],
          creator: { personId: "00000000-0000-4000-8000-000000000001", name: "Hajime Hoshino" },
          viewerPersonId: "00000000-0000-4000-8000-000000000001",
          storageConfigured: true,
          duplicateSources: [{ jobId: SOURCE_ID, title: "Accounting staff" }],
        }),
        // The framework's seat: the route's real `clientAction` over the fake
        // server — which a dropped line cuts off with the fetch's `TypeError`.
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              const form = Object.fromEntries((await request.formData()).entries());
              created.push(form);
              if (transportDown) throw new TypeError("Failed to fetch");
              if (form._action === "duplicate-job") {
                const answers = duplicateAnswers;
                if (answers !== null) return new Promise((resolve) => answers.push(resolve));
                return { ok: true as const, jobId: JOB_ID, title: "Copy of Accounting staff" };
              }
              return redirect(`/jobs/${JOB_ID}/brief`);
            },
          } as unknown as Route.ClientActionArgs),
        HydrateFallback: () => null,
        Component: Host,
        ErrorBoundary: Boundary,
      },
      { path: "/jobs/:jobId/brief", Component: () => <p data-testid="brief-landing">brief</p> },
      { path: "/candidates/count", loader: () => ({ count: 0 }) },
      {
        path: "/api/occupation-suggestions",
        loader: ({ request }: { request: Request }) => ({
          title: new URL(request.url).searchParams.get("title") ?? "",
          hits: [],
        }),
      },
    ],
    { initialEntries: ["/jobs/new"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    );
  });
  await flush();
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await settle();
  }
}

function typeInto(testId: string, value: string): void {
  const input = container.querySelector<HTMLInputElement>(`[data-testid='${testId}']`);
  if (input === null) throw new Error(`${testId} missing`);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("AC5: navigates to the newly created brief without prompting about unsaved changes", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => typeInto("posting-title", "Accounting staff"));
  // The guard's chip lives in the job head, which /jobs/new does not draw.
  expect(container.querySelector("[data-testid='job-head-editing']")).toBeNull();

  await act(async () => {
    container.querySelector<HTMLButtonElement>("[data-testid='posting-save']")?.click();
  });
  await flush();
  expect(created).toHaveLength(1);
  expect(created[0]?.intent).toBe("create");
  expect(confirm).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/brief`);
  expect(container.querySelector("[data-testid='brief-landing']")).not.toBeNull();
});

it("preserves source and title on network failure and opens the new brief on duplicate retry", async () => {
  await mount();
  transportDown = true;
  const select = container.querySelector<HTMLSelectElement>("[data-testid='duplicate-source']");
  if (select === null) throw new Error("duplicate-source missing");
  await act(async () => {
    select.value = SOURCE_ID;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const press = async (testId: string) => {
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`)?.click();
    });
    await flush();
  };
  await press("duplicate-submit");

  expect(created.map((form) => form._action)).toEqual(["duplicate-job"]);
  expect(container.textContent).not.toContain(jaCommon.error.backHome);
  const banner = container.querySelector<HTMLElement>("[data-testid='duplicate-send-failed']");
  expect(banner?.getAttribute("role")).toBe("alert");
  expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
  // The duplicate's own button is the retry: the Banner carries no second hand.
  expect(banner?.querySelector("button")).toBeNull();
  expect(select.value).toBe(SOURCE_ID);

  // The create's navigation send fails the same way: the typed title stays.
  await act(async () => typeInto("posting-title", "Accounting manager"));
  await press("posting-save");
  expect(created[1]?.intent).toBe("create");
  expect(container.textContent).not.toContain(jaCommon.error.backHome);
  expect(container.querySelectorAll("[data-testid='send-failed']")).toHaveLength(1);
  expect(container.querySelector<HTMLInputElement>("[data-testid='posting-title']")?.value).toBe(
    "Accounting manager",
  );

  transportDown = false;
  await press("duplicate-submit");
  expect(created).toHaveLength(3);
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/brief`);
});

it("keeps focus on the action and replaces the alert for every repeated duplication failure", async () => {
  await mount();
  const answers: Array<(answer: unknown) => void> = [];
  duplicateAnswers = answers;
  const refusal = () => data({ error: jaCommon.error.invalidSubmission }, { status: 400 });
  const select = container.querySelector<HTMLSelectElement>("[data-testid='duplicate-source']");
  if (select === null) throw new Error("duplicate-source missing");
  await act(async () => {
    select.value = SOURCE_ID;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const hand = () =>
    container.querySelector<HTMLButtonElement>("[data-testid='duplicate-submit']") as HTMLElement;
  const banner = () => container.querySelector<HTMLElement>("[data-testid='duplicate-error']");
  const press = async () => {
    hand().focus();
    await act(async () => {
      hand().click();
    });
    await flush();
  };

  await press();
  await act(async () => answers[0]?.(refusal()));
  await flush();
  const first = banner();
  expect(first?.getAttribute("role")).toBe("alert");
  expect(first?.textContent).toBe(jaCommon.error.invalidSubmission);
  expect(document.activeElement).toBe(hand());

  await press();
  expect(answers).toHaveLength(2);
  expect(banner()).toBeNull();
  await act(async () => answers[1]?.(refusal()));
  await flush();
  const second = banner();
  expect(second?.getAttribute("role")).toBe("alert");
  expect(second?.textContent).toBe(jaCommon.error.invalidSubmission);
  expect(second).not.toBe(first);
  expect(document.activeElement).toBe(hand());
  expect(router.state.location.pathname).toBe("/jobs/new");
});
