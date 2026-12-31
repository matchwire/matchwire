// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createMemoryRouter,
  createRoutesStub,
  data,
  RouterProvider,
  useLoaderData,
} from "react-router";
import { afterEach, expect, it } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaMaterialRequests from "../locales/ja/materialRequests.json";
import jaOrg from "../locales/ja/org.json";
import { inputByTestId, setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/org-profile";
import OrgPage, { clientAction } from "./org-profile";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

/** The `/api/companies` aggregate rows the name typeahead settles on. */
const AGGREGATE_HITS = [{ display: "Hoge Inc." }];

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
/** A response that never arrives: the line drops before the server's verdict (D-248). */
const CUT = Symbol("cut");
let requestStages: { nameStage: string | null; contactStage: string | null };

function Host() {
  const loaderData = useLoaderData() as LoaderData;
  return <OrgPage {...({ loaderData } as unknown as Route.ComponentProps)} />;
}

async function mount(): Promise<void> {
  received = [];
  responses = [];
  requestStages = { nameStage: null, contactStage: "scheduling" };
  router = createMemoryRouter(
    [
      {
        path: "/org/profile",
        loader: (): LoaderData =>
          ({
            metaTitle: "Organization — matchwire",
            forbidden: null,
            org: { name: "Acme" },
            requestStages: { ...requestStages },
          }) as LoaderData,
        // The framework's seat: the route's real `clientAction` over a
        // `serverAction` the test answers, or cuts off (`CUT`).
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              const next = responses.shift();
              if (next === CUT) throw new TypeError("Failed to fetch");
              return next ?? { ok: true };
            },
          } as unknown as Parameters<typeof clientAction>[0]),
        HydrateFallback: () => null,
        Component: Host,
      },
      { path: "/api/companies", loader: () => ({ hits: AGGREGATE_HITS }) },
    ],
    { initialEntries: ["/org/profile"] },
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

/** Real-timer wait (300ms debounce) until the listbox contains the text. */
async function settleListbox(text: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (
    container
      .querySelector<HTMLElement>("[data-testid='org-rename-listbox']")
      ?.textContent?.includes(text) !== true
  ) {
    if (Date.now() > deadline) throw new Error(`listbox never showed ${text}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

it("suggests aggregate company names from /api/companies and submits the chosen spelling on rename (AC2/AC3)", async () => {
  await mount();

  await setInputValue(inputByTestId(container, "org-rename-input"), "hoge");
  await settleListbox("Hoge Inc.");
  // Single-value field: no create row rides the aggregate's hits.
  expect(container.querySelector("[data-testid='org-rename-create']")).toBeNull();

  await act(async () => {
    byTestId("org-rename-option-0").click();
  });
  expect(inputByTestId(container, "org-rename-input").value).toBe("Hoge Inc.");

  responses.push({ ok: true });
  await click("org-rename-submit");
  await flush();
  // The picked spelling rides the hidden `name` field onto the rename intent.
  expect(received[0]).toEqual({ intent: "rename", name: "Hoge Inc." });
});

it("submits custom company names unchanged on rename (AC4)", async () => {
  await mount();

  await setInputValue(inputByTestId(container, "org-rename-input"), "Brand New Name");
  responses.push({ ok: true });
  await click("org-rename-submit");
  await flush();
  expect(received[0]).toEqual({ intent: "rename", name: "Brand New Name" });
});

it("renames through fetcher with one profile.renamed toast (AC5)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  responses.push({ ok: true });
  await click("org-rename-submit");
  await flush();

  // The dispatch left on the rename face's fetcher rail — never a navigation.
  expect(received[0]).toEqual({ intent: "rename", name: "Acme" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(toasts(jaOrg.profile.renamed)).toHaveLength(1);
});

it("disables the input and busy Save button until the response and confirms once", async () => {
  await mount();
  let release!: (value: unknown) => void;
  responses.push(
    new Promise<unknown>((resolve) => {
      release = resolve;
    }),
  );

  await click("org-rename-submit");
  const submit = byTestId("org-rename-submit") as HTMLButtonElement;
  const input = inputByTestId(container, "org-rename-input");
  expect(submit.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(submit)).toBe(true);
  expect(unpressable(input)).toBe(true);
  expect(received).toHaveLength(1);

  release({ ok: true });
  await flush();
  expect(submit.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(submit)).toBe(false);
  expect(unpressable(input)).toBe(false);
  expect(toasts(jaOrg.profile.renamed)).toHaveLength(1);
});

function expectAccessibleNameWithoutDrawnLabel(card: Element) {
  expect(inputByTestId(container, "org-rename-input").getAttribute("aria-label")).toBe("組織名");
  // No hidden label repeats the word. The one hidden element is the field's
  // resident status for a failed suggestion read, silent until one fails.
  const hidden = Array.from(card.querySelectorAll(".sr-only"));
  expect(hidden.map((element) => element.getAttribute("data-testid"))).toEqual([
    "org-rename-read-failed-status",
  ]);
  expect(hidden[0]?.textContent).toBe("");
  expect(card.textContent?.match(/組織名/g)).toHaveLength(1);
}

it("shows one organization name card with a heading and inline form without separate display, rename, ID or 2FA rows", async () => {
  await mount();
  // The first card, headed Organization name, holds the name input (pre-filled) and Save.
  expect(container.querySelectorAll("main section")).toHaveLength(2);
  const card = container.querySelector("main section");
  if (card === null) throw new Error("card missing");
  expect(Array.from(card.querySelectorAll("h2"), (h) => h.textContent)).toEqual(["組織名"]);
  expect(inputByTestId(container, "org-rename-input").value).toBe("Acme");
  expect(byTestId("org-rename-submit").textContent).toBe("保存する");
  // The input's accessible name is the same word, with no drawn label: the
  // heading already says it, and nothing else in the card repeats it.
  expectAccessibleNameWithoutDrawnLabel(card);
  // No second telling of the name and no rename heading (D-164).
  expect(container.querySelector("[data-testid='org-name']")).toBeNull();
  expect(container.textContent).not.toContain("組織名:");
  expect(container.textContent).not.toContain("名前を変更");
  expect(container.textContent).not.toContain("新しい組織名");
  // Nor in other words. Goes in the pull request that supersedes D-164.
  expect(card.textContent, "a second telling of the name is retired (D-164)").toBe(
    "組織名保存する",
  );
  expect(container.querySelector("[data-testid='org-2fa-policy-switch']")).toBeNull();
  expect(container.querySelector("[data-testid='org-2fa-policy-label']")).toBeNull();
});

it("shows 403 and 400 server messages in org-error without a toast (AC5)", async () => {
  await mount();

  responses.push(data({ error: "Only administrators may do this." }, { status: 403 }));
  await click("org-rename-submit");
  await flush();
  expect(byTestId("org-error").textContent).toBe("Only administrators may do this.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

function stageSelect(item: "name" | "contact"): HTMLSelectElement {
  return byTestId(`org-request-stage-${item}`) as HTMLSelectElement;
}

async function chooseStage(item: "name" | "contact", value: string): Promise<void> {
  const select = stageSelect(item);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("shows the sharing requests section: one select per item with its own stages and one note", async () => {
  await mount();
  const section = byTestId("org-request-stages");
  expect(Array.from(section.querySelectorAll("h2"), (h) => h.textContent)).toEqual([
    jaOrg.profile.requestStagesHeading,
  ]);
  const name = stageSelect("name");
  const contact = stageSelect("contact");
  // The name takes any of the three stages, contact details only the first two.
  expect(Array.from(name.options, (option) => [option.value, option.textContent])).toEqual([
    ["", jaOrg.profile.requestStageNameUnset],
    ["match", jaMaterialRequests.stage.match],
    ["scheduling", jaMaterialRequests.stage.scheduling],
    ["interview_passed", jaMaterialRequests.stage.interview_passed],
  ]);
  expect(Array.from(contact.options, (option) => [option.value, option.textContent])).toEqual([
    ["", jaOrg.profile.requestStageContactUnset],
    ["match", jaMaterialRequests.stage.match],
    ["scheduling", jaMaterialRequests.stage.scheduling],
  ]);
  // The stored stages show, and each select is named by its row and described by the one note.
  expect(name.value).toBe("");
  expect(contact.value).toBe("scheduling");
  const notes = section.querySelectorAll("p");
  expect(notes).toHaveLength(1);
  expect(notes[0]?.textContent).toBe(jaOrg.profile.requestStagesNote);
  for (const [select, label] of [
    [name, jaOrg.profile.requestStageName],
    [contact, jaOrg.profile.requestStageContact],
  ] as const) {
    const labelledBy = select.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(labelledBy)?.textContent).toBe(label);
    expect(select.getAttribute("aria-describedby")).toBe(notes[0]?.id);
  }
});

it("saves a stage on change through the page's rail: both selects wait, then one Saved toast", async () => {
  await mount();
  const locationKey = router.state.location.key;
  let release!: (value: unknown) => void;
  responses.push(
    new Promise<unknown>((resolve) => {
      release = resolve;
    }),
  );

  await chooseStage("name", "interview_passed");
  expect(received).toEqual([
    { intent: "set-request-stage", item: "name", stage: "interview_passed" },
  ]);
  expect(unpressable(stageSelect("name"))).toBe(true);
  expect(unpressable(stageSelect("contact"))).toBe(true);
  // The name's own Save waits on the same rail.
  expect(unpressable(byTestId("org-rename-submit"))).toBe(true);

  requestStages = { nameStage: "interview_passed", contactStage: "scheduling" };
  release({ ok: true, saved: "stages" });
  await flush();
  expect(router.state.location.key).toBe(locationKey);
  expect(unpressable(stageSelect("name"))).toBe(false);
  expect(stageSelect("name").value).toBe("interview_passed");
  expect(toasts(jaOrg.profile.requestStagesSaved)).toHaveLength(1);

  // Back to "no stage": the empty value is what the row sends.
  responses.push({ ok: true, saved: "stages" });
  requestStages = { nameStage: null, contactStage: "scheduling" };
  await chooseStage("name", "");
  await flush();
  expect(received[1]).toEqual({ intent: "set-request-stage", item: "name", stage: "" });
  expect(stageSelect("name").value).toBe("");
});

it("shows a refused stage save in the sharing requests section and puts the stored stage back, without a toast", async () => {
  await mount();
  responses.push(
    data({ error: "Only administrators may do this.", saved: "stages" }, { status: 403 }),
  );
  await chooseStage("contact", "match");
  await flush();
  const error = byTestId("org-error");
  expect(error.textContent).toBe("Only administrators may do this.");
  expect(byTestId("org-request-stages").contains(error)).toBe(true);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(stageSelect("contact").value).toBe("scheduling");

  // While the name's own save runs, the stage's refusal stays in its section.
  let release!: (value: unknown) => void;
  responses.push(
    new Promise<unknown>((resolve) => {
      release = resolve;
    }),
  );
  await click("org-rename-submit");
  expect(byTestId("org-request-stages").contains(byTestId("org-error"))).toBe(true);
  // A refusal of the name's save is then shown in the name's section.
  release(data({ error: "Enter an organization name.", saved: "name" }, { status: 400 }));
  await flush();
  expect(byTestId("org-error").textContent).toBe("Enter an organization name.");
  expect(byTestId("org-request-stages").contains(byTestId("org-error"))).toBe(false);
});

it("shows a cut-off stage send in the sharing requests section, and its retry sends the chosen stage", async () => {
  await mount();
  responses.push(CUT);
  await chooseStage("contact", "match");
  await flush();
  const failed = byTestId("send-failed");
  expect(byTestId("org-request-stages").contains(failed)).toBe(true);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // Nothing was stored, so the select shows the stored stage again.
  expect(stageSelect("contact").value).toBe("scheduling");

  responses.push({ ok: true, saved: "stages" });
  requestStages = { nameStage: null, contactStage: "match" };
  await click("send-failed-retry");
  await flush();
  // The retry carries the stage the person chose, not the one the select went back to.
  expect(received[1]).toEqual({ intent: "set-request-stage", item: "contact", stage: "match" });
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(stageSelect("contact").value).toBe("match");
  expect(toasts(jaOrg.profile.requestStagesSaved)).toHaveLength(1);
});

it("uses the actual organization UUID instead of a placeholder in no_admin bootstrap instructions (AC8)", () => {
  const organizationId = "33333333-3333-4333-8333-333333333333";
  const Stub = createRoutesStub([
    {
      path: "/org/profile",
      Component: () => (
        <OrgPage
          {...({
            loaderData: {
              metaTitle: "Organization — matchwire",
              forbidden: "no_admin",
              organizationId,
              org: null,
            },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/profile"]} />
    </I18nextProvider>,
  );
  expect(markup).toContain('data-testid="org-forbidden-bootstrap"');
  expect(markup).toContain(`--organization ${organizationId}`);
  expect(markup).not.toContain("&lt;organizations.id&gt;");
  expect(markup).not.toContain("<organizations.id>");
});
