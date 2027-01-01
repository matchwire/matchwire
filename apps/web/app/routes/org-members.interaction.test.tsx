// @vitest-environment jsdom
import { act, type ComponentType, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  Link,
  createMemoryRouter,
  createRoutesStub,
  data,
  useLoaderData,
  useLocation,
  useRouteError,
} from "react-router";
import { RouterProvider } from "react-router/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { byTestId as queryTestId } from "../components/kept-read.test-helper";
import { NavigationProgress } from "../components/navigation-progress";
import { DropdownMenuItem, DropdownMenuItemSlot } from "../components/ui/dropdown-menu";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import jaOrg from "../locales/ja/org.json";
import type { Route } from "./+types/org-members";
import OrgMembersPage, { clientAction } from "./org-members";
import { RouteErrorContent } from "../components/shell/route-error";
import { overlayIsClosing } from "../components/ui/overlay-closing";
import { SENTENCE_AFTER_CLOSE_MS } from "../components/ui/page-settle";
import {
  settleOverlayOpenFocus,
  settleReturnedFocus,
} from "../components/ui/overlay-open-focus.test-helper";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import { textsAroundList } from "../testing/markup-tree";
import { unpressable } from "../testing/unpressable";

/**
 * The component table of a build with a fragment at `org-members.row-menu`,
 * swapped per test: empty, as a community build's, unless a test fills it.
 */
const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

const ROW_MENU_POINT_ID = "org-members.row-menu";

/**
 * A fake fragment at the row menu's point: one item on the rows its data
 * marks, and — once the page turned the menu to it — a confirm that puts a
 * module's intent about that person on the page's rail. It wears what the
 * page handed it (`name`, `busy`) as attributes.
 */
function TestEeRowItem({
  personId,
  name,
  busy,
  submit,
  confirming,
  askConfirm,
  data,
}: {
  readonly personId: string;
  readonly name: string;
  readonly busy: boolean;
  readonly submit: (formData: FormData) => boolean;
  readonly confirming: boolean;
  readonly askConfirm: () => void;
  readonly data: { readonly marked?: readonly string[] };
}) {
  if (data.marked?.includes(personId) !== true) return null;
  if (confirming) {
    return (
      <div data-testid={`test-ee-face-${personId}`} data-name={name} data-busy={String(busy)}>
        <DropdownMenuItemSlot
          onSelect={() => {
            const formData = new FormData();
            formData.set("intent", "test-ee-intent");
            formData.set("personId", personId);
            submit(formData);
          }}
        >
          <button type="button" data-testid={`test-ee-confirm-${personId}`}>
            confirm
          </button>
        </DropdownMenuItemSlot>
      </div>
    );
  }
  return (
    <DropdownMenuItem
      data-testid={`test-ee-item-${personId}`}
      onSelect={(event) => {
        event.preventDefault();
        askConfirm();
      }}
    >
      test ee item
    </DropdownMenuItem>
  );
}

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";

const MEMBER_ROWS = [
  {
    personId: ADMIN_ID,
    name: "Admin User",
    email: "admin@example.com",
    role: "admin",
    since: "2026-06-01T00:00:00.000Z",
    avatarUrl: "https://cdn.example/admin.webp",
  },
  {
    personId: MEMBER_ID,
    name: "Invited User",
    email: "sumiko@example.com",
    role: "member",
    since: "2026-07-01T00:00:00.000Z",
    avatarUrl: null,
  },
];

function loaderData(overrides: Record<string, unknown> = {}): LoaderData {
  return {
    metaTitle: "Members — matchwire",
    forbidden: null,
    organizationId: "00000000-0000-0000-0000-000000000001",
    tab: "members",
    q: "",
    role: undefined,
    page: 1,
    members: {
      rows: MEMBER_ROWS,
      total: 2,
      memberCount: 2,
      adminCount: 1,
    },
    invites: { rows: [], total: 0, pendingCount: 0 },
    ...overrides,
  } as unknown as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];

function Host() {
  const data_ = useLoaderData() as LoaderData;
  return <OrgMembersPage {...({ loaderData: data_ } as unknown as Route.ComponentProps)} />;
}

/** The page beside the root layout's waiting scrim, which can take the focus from it. */
function HostUnderScrim() {
  return (
    <>
      <NavigationProgress />
      <Host />
    </>
  );
}

/** A response the test resolves later, holding the fetcher in flight. */
function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The shell's boundary face — what a cut-off write would land on without the route's `clientAction`. */
function Boundary() {
  return <RouteErrorContent error={useRouteError()} homeHref="/org" />;
}

async function mount(data_: LoaderData = loaderData()): Promise<void> {
  received = [];
  responses = [];
  router = createMemoryRouter(
    [
      {
        path: "/org/members",
        loader: (): LoaderData => data_,
        // The framework's seat: the route's real `clientAction` over a
        // `serverAction` answering the next queued response — or throwing an
        // `Error` one, as a cut-off POST throws the fetch's `TypeError`.
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              const next = responses.shift() ?? { ok: true, intent: "changeRole" };
              if (next instanceof Error) throw next;
              return next;
            },
          } as unknown as Route.ClientActionArgs),
        HydrateFallback: () => null,
        Component: Host,
        ErrorBoundary: Boundary,
      },
    ],
    { initialEntries: ["/org/members"] },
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  table.components = {};
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    document.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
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

/** The invite modal's closing interval ends, on the real clock. */
async function closeSettled(): Promise<void> {
  await act(() => vi.waitFor(() => expect(overlayIsClosing()).toBe(false)));
}

/**
 * Past the moment the band that entered under the modal would be drawn again
 * as a new node (D-370, D-442) unless a hand is inside it: focus has rested
 * the longer rest after the close.
 */
async function pageSettled(): Promise<void> {
  await closeSettled();
  await act(() => new Promise((resolve) => setTimeout(resolve, SENTENCE_AFTER_CLOSE_MS + 200)));
}

function byTestId(testId: string): HTMLElement {
  // Kebab menus render in a body-level portal, so search the DOCUMENT.
  const element = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

/** Change a row select's value — the row stages it and opens its confirm. */
async function changeSelect(testId: string, value: string): Promise<void> {
  const select = document.querySelector<HTMLSelectElement>(`[data-testid='${testId}']`);
  if (select === null) throw new Error(`${testId} missing`);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** Open a Radix dropdown trigger (pointerdown is its open gesture). */
async function openMenu(testId: string): Promise<void> {
  const trigger = byTestId(testId);
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    trigger.click();
  });
  await flush();
}

/** A keydown on the element that holds focus — the menu's grammar lives on keydown. */
async function pressKey(key: string): Promise<void> {
  const target = document.activeElement ?? document.body;
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  // Roving focus moves the arrow keys' focus in a timeout; the router too.
  await flush();
}

/** Open a kebab by keyboard: focus the trigger, Enter. Radix lands on the first item. */
async function openMenuByKeyboard(testId: string): Promise<void> {
  const trigger = byTestId(testId);
  await act(async () => {
    trigger.focus();
  });
  await pressKey("Enter");
}

const activeTestId = (): string | null =>
  (document.activeElement as HTMLElement | null)?.dataset.testid ?? null;

/** The armed confirm's own cancel button (focus lands there on arming). */
function confirmCancel(): HTMLButtonElement {
  const cancel = document.querySelector<HTMLButtonElement>(
    "[data-confirm-armed] [data-confirm-cancel]",
  );
  if (cancel === null) throw new Error("confirm cancel missing");
  return cancel;
}

function selectValue(testId: string): string | undefined {
  return document.querySelector<HTMLSelectElement>(`[data-testid='${testId}']`)?.value;
}

function toasts(text: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

/** Open the invite modal and fill its textarea (uncontrolled — plain value). */
async function openInviteModal(emails: string): Promise<void> {
  await click("org-invite-open");
  const textarea = document.querySelector<HTMLTextAreaElement>("[data-testid='org-invite-emails']");
  if (textarea === null) throw new Error("org-invite-emails missing");
  // The recipients field takes the opening focus one deferral after the
  // paint (D-245, AC7); the async `act` above may already span that tick, so
  // only the destination is pinned here (the timing lives in `dialog.test.tsx`).
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(textarea);
  await act(async () => {
    textarea.value = emails;
  });
}

/** Hand the hidden CSV input a file and fire its change event. */
async function chooseCsvFile(content: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>("[data-testid='org-invite-csv-file']");
  if (input === null) throw new Error("org-invite-csv-file missing");
  const file = new File([content], "invites.csv", { type: "text/csv" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    // FileReader-free path: File#text resolves on a microtask.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

/**
 * Mount with a URL-reading loader (the server's shape): a navigation that
 * changes `tab`/`q`/`role` re-renders the page from the URL, the way a tab
 * click, a debounced search or a bulk's invites-tab landing does. `hold`,
 * when set, is awaited by every loader call so a test can keep a landing
 * back and type over it. `reads` lists the addresses the loader was asked for.
 */
let holdLoader: Promise<unknown> | null = null;
let reads: string[] = [];
async function mountReadingUrl(
  initialEntry: string,
  overrides: Record<string, unknown> = {},
  Component: ComponentType = Host,
  destination: Promise<unknown> | null = null,
): Promise<void> {
  received = [];
  responses = [];
  holdLoader = null;
  reads = [];
  router = createMemoryRouter(
    [
      {
        path: "/org/members",
        loader: async ({ request }): Promise<LoaderData> => {
          const url = new URL(request.url);
          reads.push(url.pathname + url.search);
          if (holdLoader !== null) await holdLoader;
          return loaderData({
            ...overrides,
            tab: url.searchParams.get("tab") === "invites" ? "invites" : "members",
            q: (url.searchParams.get("q") ?? "").trim(),
            role: url.searchParams.get("role") || undefined,
          });
        },
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true, intent: "changeRole" };
        },
        HydrateFallback: () => null,
        Component,
      },
      { path: "/org/jobs", loader: () => destination, element: <div /> },
    ],
    { initialEntries: [initialEntry] },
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

/** Type into the search box the way a keystroke does (React's onChange rides `input`). */
async function typeSearch(value: string): Promise<void> {
  const input = byTestId("org-members-search") as HTMLInputElement;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Let the search box's 300 ms debounce fire and its navigation settle. */
async function settleDebounce(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await flush();
}

const searchValue = (): string => (byTestId("org-members-search") as HTMLInputElement).value;
const urlParams = (): URLSearchParams => new URLSearchParams(router.state.location.search);

it.each([
  ["/org/members", false],
  ["/org/members", true],
  ["/org/members?tab=invites", false],
  ["/org/members?tab=invites", true],
] as const)(
  "leaves %s without a delayed search when the next page waits: %s",
  async (url, slow) => {
    const destination = deferred();
    await mountReadingUrl(
      url,
      {},
      () => (
        <>
          <Host />
          <Link to="/org/jobs" data-testid="jobs">
            Jobs
          </Link>
        </>
      ),
      slow ? destination.promise : null,
    );
    vi.useFakeTimers();
    await typeSearch("a");
    await click("jobs");
    await act(() => vi.advanceTimersByTimeAsync(301));
    await act(async () => destination.resolve(null));
    expect(reads).toEqual([url]);
    expect(router.state.location.pathname).toBe("/org/jobs");
  },
);

it("searches once 300ms after the last key", async () => {
  await mountReadingUrl("/org/members");
  vi.useFakeTimers();
  await typeSearch("a");
  await act(() => vi.advanceTimersByTimeAsync(200));
  await typeSearch("ab");
  await act(() => vi.advanceTimersByTimeAsync(299));
  expect(reads).toHaveLength(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(reads).toHaveLength(2);
  expect(urlParams().get("q")).toBe("ab");
});

it("places only Invite at the end of the first card row without an explanation", async () => {
  await mount();
  const headRow = byTestId("org-invite-open").closest("div");
  if (headRow === null) throw new Error("head row missing");
  // No lead sentence beside the button: the structure already says what the
  // tab is for (D-163). The button keeps its right-edge seat.
  expect(headRow.querySelector("p")).toBeNull();
  expect(headRow.textContent).toBe(jaOrg.members.inviteOpen);
  expect(byTestId("org-invite-open").parentElement?.className).toContain("ml-auto");
});

it("opens confirmation on role selection and saves once by fetcher with a toast and no navigation on confirmation", async () => {
  await mount();
  const locationKey = router.state.location.key;

  responses.push({ ok: true, intent: "changeRole" });
  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "evaluator");
  await flush();
  // Staged, not sent: the question names who, from what to what, and what
  // they will then see; the rail is untouched and no toast fired.
  expect(received).toHaveLength(0);
  const question = byTestId(`org-member-role-question-${MEMBER_ID}`).textContent ?? "";
  expect(question).toContain("Invited User");
  expect(question).toContain("「メンバー」");
  expect(question).toContain("「評価者」");
  expect(question).toContain("依頼された評価だけ");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // Focus landed on the confirm's cancel, never on the confirm button.
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(confirmCancel());
  // The idle select is gone from the row while the band is open (no resting
  // Save button ever sat beside it either).
  expect(queryTestId(`org-member-role-select-${MEMBER_ID}`)).toBeNull();

  await click(`org-member-role-confirm-${MEMBER_ID}`);
  await flush();
  expect(received).toEqual([{ intent: "changeRole", personId: MEMBER_ID, role: "evaluator" }]);
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(toasts(jaOrg.members.roleChangedNote)).toHaveLength(1);
  expect(queryTestId(`org-member-role-question-${MEMBER_ID}`)).toBeNull();
});

it("restores the saved role and selector focus on Cancel or Escape without submission", async () => {
  await mount();

  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "admin");
  expect(byTestId(`org-member-role-question-${MEMBER_ID}`)).toBeTruthy();
  await act(async () => {
    confirmCancel().click();
  });
  await flush();
  expect(queryTestId(`org-member-role-question-${MEMBER_ID}`)).toBeNull();
  expect(selectValue(`org-member-role-select-${MEMBER_ID}`)).toBe("member");
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(byTestId(`org-member-role-select-${MEMBER_ID}`));
  expect(received).toHaveLength(0);

  // Escape inside the armed face takes the same way out.
  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "evaluator");
  const cancel = confirmCancel();
  await act(async () => {
    cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await flush();
  expect(queryTestId(`org-member-role-question-${MEMBER_ID}`)).toBeNull();
  expect(selectValue(`org-member-role-select-${MEMBER_ID}`)).toBe("member");
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(byTestId(`org-member-role-select-${MEMBER_ID}`));
  expect(received).toHaveLength(0);
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("resets the first role selection and keeps one confirmation when changing another row", async () => {
  // Two admins: the admin's row carries a select too.
  await mount(
    loaderData({
      members: { rows: MEMBER_ROWS, total: 2, memberCount: 2, adminCount: 2 },
    }),
  );
  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "evaluator");
  expect(byTestId(`org-member-role-question-${MEMBER_ID}`)).toBeTruthy();

  await changeSelect(`org-member-role-select-${ADMIN_ID}`, "member");
  expect(queryTestId(`org-member-role-question-${MEMBER_ID}`)).toBeNull();
  expect(selectValue(`org-member-role-select-${MEMBER_ID}`)).toBe("member");
  expect(byTestId(`org-member-role-question-${ADMIN_ID}`).textContent).toContain("Admin User");
  expect(document.querySelectorAll("[data-confirm-armed]")).toHaveLength(1);
  expect(received).toHaveLength(0);
});

it("retains the new role until revalidation and restores the saved role with a banner on 400", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "evaluator");
  await click(`org-member-role-confirm-${MEMBER_ID}`);
  // Accepted and in flight: the select is back, showing the NEW role.
  expect(received).toHaveLength(1);
  expect(queryTestId(`org-member-role-question-${MEMBER_ID}`)).toBeNull();
  expect(selectValue(`org-member-role-select-${MEMBER_ID}`)).toBe("evaluator");

  // The server refuses (the loader data never moves): the saved role returns
  // and the refusal rides the banner, no toast.
  pending.resolve(data({ error: "Cannot change the last administrator." }, { status: 400 }));
  await flush();
  expect(selectValue(`org-member-role-select-${MEMBER_ID}`)).toBe("member");
  expect(byTestId("org-members-error").textContent).toBe("Cannot change the last administrator.");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("omits confirmation UI from idle SSR and keeps the sole administrator role static", () => {
  const markup = pagedMarkup({});
  expect(markup).not.toContain("org-member-role-question-");
  expect(markup).not.toContain("org-member-role-confirm-");
  expect(markup).not.toContain("data-confirm-armed");
  expect(markup).toContain(`data-testid="org-member-role-select-${MEMBER_ID}"`);
  expect(markup).toContain(`data-testid="org-member-role-${ADMIN_ID}"`);
  expect(markup).not.toContain(`org-member-role-select-${ADMIN_ID}`);
  const invites = pagedMarkup(
    { tab: "invites", invites: { rows: PAGED_INVITE_ROWS, total: 1, pendingCount: 1 } },
    "/org/members?tab=invites",
  );
  expect(invites).not.toContain("org-invite-revoke-note-");
  expect(invites).not.toContain("org-invite-revoke-confirm-");
});

it("confirms removal inside the menu with one action and toast or cancels without effect (AC-web6)", async () => {
  await mount();

  // Step 1: Cancel — the menu closes, nothing is submitted.
  await openMenu(`org-member-menu-${MEMBER_ID}`);
  await click(`org-member-remove-${MEMBER_ID}`);
  expect(byTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeTruthy();
  expect(document.body.textContent).toContain(jaOrg.members.removeWarning);
  await click(`org-member-remove-cancel-${MEMBER_ID}`);
  await flush();
  expect(received).toHaveLength(0);
  expect(queryTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeNull();

  // Step 2: Confirm — the remove intent goes out on the rail, with its toast.
  responses.push({ ok: true, intent: "remove" });
  await openMenu(`org-member-menu-${MEMBER_ID}`);
  await click(`org-member-remove-${MEMBER_ID}`);
  await click(`org-member-remove-confirm-${MEMBER_ID}`);
  await flush();
  expect(received[0]).toEqual({ intent: "remove", personId: MEMBER_ID });
  expect(toasts(jaOrg.members.removedNote)).toHaveLength(1);
});

it("offers module actions only on marked rows before removal, submits via inline confirmation and restores the menu after progress and feedback", async () => {
  table.components = { [ROW_MENU_POINT_ID]: TestEeRowItem };
  // Two admins: both rows carry a menu. The load marked one of them.
  await mount(
    loaderData({
      members: { rows: MEMBER_ROWS, total: 2, memberCount: 2, adminCount: 2 },
      [ROW_MENU_POINT_ID]: { marked: [MEMBER_ID] },
    }),
  );
  await openMenu(`org-member-menu-${ADMIN_ID}`);
  expect(queryTestId(`test-ee-item-${ADMIN_ID}`)).toBeNull();
  expect(byTestId(`org-member-remove-${ADMIN_ID}`)).toBeTruthy();
  await pressKey("Escape");

  await openMenu(`org-member-menu-${MEMBER_ID}`);
  const item = byTestId(`test-ee-item-${MEMBER_ID}`);
  const remove = byTestId(`org-member-remove-${MEMBER_ID}`);
  expect(item.compareDocumentPosition(remove) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

  await click(`test-ee-item-${MEMBER_ID}`);
  const face = byTestId(`test-ee-face-${MEMBER_ID}`);
  expect(face.getAttribute("data-name")).toBe("Invited User");
  expect(face.getAttribute("data-busy")).toBe("false");
  expect(queryTestId(`org-member-remove-${MEMBER_ID}`)).toBeNull();
  expect(queryTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeNull();
  expect(received).toHaveLength(0);

  const pending = deferred();
  responses.push(pending.promise);
  await click(`test-ee-confirm-${MEMBER_ID}`);
  expect(received).toEqual([{ intent: "test-ee-intent", personId: MEMBER_ID }]);
  // Selecting closed the menu; the row's ⋯ is the hand left standing.
  expect(queryTestId(`test-ee-face-${MEMBER_ID}`)).toBeNull();
  expectBusy(`org-member-menu-${MEMBER_ID}`);
  expectHeld(`org-member-menu-${ADMIN_ID}`);
  pending.resolve({ ok: true, intent: "test-ee-intent", note: "test ee done" });
  await flush();
  expect(toasts("test ee done")).toHaveLength(1);
  expectIdle(`org-member-menu-${MEMBER_ID}`);

  await openMenu(`org-member-menu-${MEMBER_ID}`);
  expect(byTestId(`test-ee-item-${MEMBER_ID}`)).toBeTruthy();
  expect(byTestId(`org-member-remove-${MEMBER_ID}`)).toBeTruthy();
});

it("a fragment whose load had nothing to draw on the page leaves every row's menu the page's alone", async () => {
  table.components = { [ROW_MENU_POINT_ID]: TestEeRowItem };
  await mount(
    loaderData({ members: { rows: MEMBER_ROWS, total: 2, memberCount: 2, adminCount: 2 } }),
  );
  await openMenu(`org-member-menu-${MEMBER_ID}`);
  expect(queryTestId(`test-ee-item-${MEMBER_ID}`)).toBeNull();
  expect(byTestId(`org-member-remove-${MEMBER_ID}`)).toBeTruthy();
});

it("removes by keyboard via Enter, Cancel focus, ArrowUp and Enter with one toast", async () => {
  await mount();
  responses.push({ ok: true, intent: "remove" });

  await openMenuByKeyboard(`org-member-menu-${MEMBER_ID}`);
  expect(activeTestId()).toBe(`org-member-remove-${MEMBER_ID}`);
  await pressKey("Enter");
  // Step one only reveals the face; focus lands on Cancel, never on the danger verb.
  expect(received).toHaveLength(0);
  expect(byTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeTruthy();
  expect(activeTestId()).toBe(`org-member-remove-cancel-${MEMBER_ID}`);
  await pressKey("ArrowUp");
  expect(activeTestId()).toBe(`org-member-remove-confirm-${MEMBER_ID}`);
  await pressKey("Enter");
  await flush();
  expect(received).toEqual([{ intent: "remove", personId: MEMBER_ID }]);
  expect(toasts(jaOrg.members.removedNote)).toHaveLength(1);
  expect(queryTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeNull();
});

it("closes without submission and restores menu trigger focus on Enter or Escape from Cancel", async () => {
  await mount();

  await openMenuByKeyboard(`org-member-menu-${MEMBER_ID}`);
  await pressKey("Enter");
  expect(activeTestId()).toBe(`org-member-remove-cancel-${MEMBER_ID}`);
  await pressKey("Enter");
  expect(received).toHaveLength(0);
  expect(queryTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeNull();
  expect(activeTestId()).toBe(`org-member-menu-${MEMBER_ID}`);

  await openMenuByKeyboard(`org-member-menu-${MEMBER_ID}`);
  await pressKey("Enter");
  expect(activeTestId()).toBe(`org-member-remove-cancel-${MEMBER_ID}`);
  await pressKey("Escape");
  expect(received).toHaveLength(0);
  expect(queryTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeNull();
  expect(activeTestId()).toBe(`org-member-menu-${MEMBER_ID}`);
});

it("revokes invitations via Enter, Cancel focus, ArrowUp and Enter with one toast", async () => {
  await mount(invitesTabData());
  responses.push({ ok: true, intent: "revokeInvite" });

  await openMenuByKeyboard(`org-invite-menu-${INVITE_ID}`);
  // The first item is copy; the danger verb is the third.
  expect(activeTestId()).toBe(`org-invite-copy-${INVITE_ID}`);
  await pressKey("End");
  expect(activeTestId()).toBe(`org-invite-revoke-${INVITE_ID}`);
  await pressKey("Enter");
  expect(received).toHaveLength(0);
  expect(activeTestId()).toBe(`org-invite-revoke-cancel-${INVITE_ID}`);
  await pressKey("ArrowUp");
  expect(activeTestId()).toBe(`org-invite-revoke-confirm-${INVITE_ID}`);
  await pressKey("Enter");
  await flush();
  expect(received).toEqual([{ intent: "revokeInvite", invitationId: INVITE_ID }]);
  expect(toasts(jaOrg.members.revokedNote)).toHaveLength(1);
  expect(queryTestId(`org-invite-revoke-confirm-${INVITE_ID}`)).toBeNull();
});

it("links confirmation to the explanatory note via aria-describedby for arrow navigation", async () => {
  await mount();
  await openMenu(`org-member-menu-${MEMBER_ID}`);
  await click(`org-member-remove-${MEMBER_ID}`);
  const removeNoteId = byTestId(`org-member-remove-confirm-${MEMBER_ID}`).getAttribute(
    "aria-describedby",
  );
  expect(removeNoteId).toBe(`org-member-remove-note-${MEMBER_ID}`);
  expect(document.getElementById(removeNoteId ?? "")?.textContent).toBe(
    jaOrg.members.removeWarning,
  );
  await pressKey("Escape");

  act(() => {
    root.unmount();
  });
  container.remove();
  await mount(invitesTabData());
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-revoke-${INVITE_ID}`);
  const revokeNoteId = byTestId(`org-invite-revoke-confirm-${INVITE_ID}`).getAttribute(
    "aria-describedby",
  );
  expect(revokeNoteId).toBe(`org-invite-revoke-note-${INVITE_ID}`);
  expect(document.getElementById(revokeNoteId ?? "")?.textContent).toBe(
    "pending@example.comへの招待を取り消します。送った招待URLは使えなくなります。",
  );
});

it("locks the sole administrator role with a note and no menu but allows editing with two administrators (AC-web5)", async () => {
  await mount();
  // adminCount=1: the admin row is pinned, the member row stays interactive.
  expect(byTestId(`org-member-role-${ADMIN_ID}`).textContent).toBe("管理者");
  expect(byTestId(`org-last-admin-note-${ADMIN_ID}`).textContent).toBe(jaOrg.members.lastAdminNote);
  expect(queryTestId(`org-member-role-select-${ADMIN_ID}`)).toBeNull();
  expect(queryTestId(`org-member-menu-${ADMIN_ID}`)).toBeNull();
  expect(queryTestId(`org-member-role-select-${MEMBER_ID}`)).toBeTruthy();
  expect(queryTestId(`org-member-menu-${MEMBER_ID}`)).toBeTruthy();

  act(() => {
    root.unmount();
  });
  container.remove();

  // adminCount=2: the same admin row returns to a normal interactive row.
  await mount(
    loaderData({
      members: { rows: MEMBER_ROWS, total: 2, memberCount: 2, adminCount: 2 },
    }),
  );
  expect(queryTestId(`org-member-role-select-${ADMIN_ID}`)).toBeTruthy();
  expect(queryTestId(`org-member-menu-${ADMIN_ID}`)).toBeTruthy();
  expect(queryTestId(`org-last-admin-note-${ADMIN_ID}`)).toBeNull();
});

it("shows two-line member names and counts with shared search and filters across members and invitations (AC-web1/2/10)", async () => {
  await mount(
    loaderData({
      tab: "invites",
      q: "pending",
      invites: {
        rows: [
          {
            invitationId: "33333333-3333-4333-8333-333333333333",
            email: "pending@example.com",
            role: "member",
            invitedAt: "2026-08-01T00:00:00.000Z",
            copyable: false,
            expiresAt: "2026-08-08T00:00:00.000Z",
            expired: false,
          },
        ],
        total: 1,
        pendingCount: 3,
      },
    }),
  );
  // Tab labels carry the filter-independent totals: the invites label reads
  // the pending count, never the narrowed page's total.
  expect(byTestId("org-members-tab-members").textContent).toBe("メンバー2");
  expect(byTestId("org-members-tab-invites").textContent).toBe("招待中3");
  // The invites tab is a table of pending rows (Email/Role/invitation date).
  const invitesTable = byTestId("org-invites-table");
  expect(invitesTable.textContent).toContain("pending@example.com");
  expect(invitesTable.textContent).toContain("メンバー");
  // The SAME search/filter row stands on the invites tab, named for
  // invitations, and its GET form pins the tab so a submit stays here.
  const invitesSearch = byTestId("org-members-search") as HTMLInputElement;
  expect(invitesSearch.getAttribute("aria-label")).toBe("招待を検索");
  expect(invitesSearch.value).toBe("pending");
  expect(queryTestId("org-members-role-filter")).toBeTruthy();
  const invitesForm = invitesSearch.closest("form");
  expect(
    invitesForm?.querySelector('input[type="hidden"][name="tab"]')?.getAttribute("value"),
  ).toBe("invites");

  act(() => {
    root.unmount();
  });
  container.remove();

  await mount();
  // Members tab: the 2-line name cell (name + email) inside the table, and
  // the search + role filter controls named for members, with no hidden
  // `tab` (absent `tab` is the members tab's canonical form).
  const row = byTestId(`org-member-${MEMBER_ID}`);
  expect(row.textContent).toContain("Invited User");
  expect(row.textContent).toContain("sumiko@example.com");
  const membersSearch = byTestId("org-members-search");
  expect(membersSearch.getAttribute("aria-label")).toBe("メンバーを検索");
  expect(queryTestId("org-members-role-filter")).toBeTruthy();
  expect(membersSearch.closest("form")?.querySelector('input[name="tab"]')).toBeNull();
});

it("resets search and role filters on tab switch", async () => {
  // A URL-reading loader, so a tab click (which drops q/role from the URL)
  // re-renders the page the way the server would.
  received = [];
  responses = [];
  router = createMemoryRouter(
    [
      {
        path: "/org/members",
        loader: ({ request }): LoaderData => {
          const url = new URL(request.url);
          return loaderData({
            tab: url.searchParams.get("tab") === "invites" ? "invites" : "members",
            q: url.searchParams.get("q") ?? "",
            role: url.searchParams.get("role") ?? undefined,
          });
        },
        HydrateFallback: () => null,
        Component: Host,
      },
    ],
    { initialEntries: ["/org/members?q=abc&role=admin"] },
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
  expect((byTestId("org-members-search") as HTMLInputElement).value).toBe("abc");
  expect((byTestId("org-members-role-filter") as HTMLSelectElement).value).toBe("admin");
  // The tabs are links: a click navigates.
  const pressTab = async (testId: string) => {
    await act(async () => {
      byTestId(testId).click();
    });
    await flush();
  };

  // A search typed just before the switch belongs to the tab being left:
  // its 300ms debounce is dropped by the tab link's click, so no `q=`
  // navigation follows the switch.
  const typed = byTestId("org-members-search") as HTMLInputElement;
  await setInputValue(typed, "abcd");
  await pressTab("org-members-tab-invites");
  expect(router.state.location.search).toBe("?tab=invites");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(router.state.location.search).toBe("?tab=invites");
  // The invites tab's row stands where the members tab's row stood, empty.
  const invitesSearch = byTestId("org-members-search") as HTMLInputElement;
  expect(invitesSearch.value).toBe("");
  expect((byTestId("org-members-role-filter") as HTMLSelectElement).value).toBe("");
  expect(invitesSearch.getAttribute("aria-label")).toBe("招待を検索");
  expect(invitesSearch.closest("form")?.querySelector('input[name="tab"]')).toBeTruthy();

  // The reverse switch drops a pending invites search the same way.
  const typedBack = byTestId("org-members-search") as HTMLInputElement;
  await setInputValue(typedBack, "efgh");
  await pressTab("org-members-tab-members");
  expect(router.state.location.search).toBe("");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(router.state.location.search).toBe("");
  expect((byTestId("org-members-search") as HTMLInputElement).value).toBe("");
  expect(byTestId("org-members-search").getAttribute("aria-label")).toBe("メンバーを検索");
});

it("clears q and role after bulk invitation and lets the same query trigger navigation again on ?tab=invites", async () => {
  await mountReadingUrl("/org/members?tab=invites&q=abc&role=admin");
  expect(searchValue()).toBe("abc");
  expect(selectValue("org-members-role-filter")).toBe("admin");

  await openInviteModal("new@example.com");
  responses.push({ ok: true, bulk: { created: 1, mailed: 1, failures: [] } });
  await click("org-invite-submit");
  await flush();
  // The landing dropped q and role from the URL; the fields say so too —
  // the list under them is the full one.
  expect(router.state.location.search).toBe("?tab=invites");
  expect(searchValue()).toBe("");
  expect(selectValue("org-members-role-filter")).toBe("");

  // The same word again, with nothing to clear first: a change, a debounce,
  // a `q=` navigation that keeps the tab.
  await typeSearch("abc");
  expect(searchValue()).toBe("abc");
  await settleDebounce();
  expect(urlParams().get("q")).toBe("abc");
  expect(urlParams().get("tab")).toBe("invites");
  expect(searchValue()).toBe("abc");
});

it("preserves focus, trailing spaces and continued typing across earlier trimmed search responses", async () => {
  await mountReadingUrl("/org/members");

  await typeSearch("abc");
  await settleDebounce();
  expect(urlParams().get("q")).toBe("abc");
  expect(searchValue()).toBe("abc");
  expect(activeTestId()).toBe("org-members-search");

  // The loader trims: the URL's `q=abc ` lands as "abc", and the typed
  // spelling (trailing space included) stays in the box.
  await typeSearch("abc ");
  await settleDebounce();
  expect(urlParams().get("q")).toBe("abc ");
  expect(searchValue()).toBe("abc ");
  expect(activeTestId()).toBe("org-members-search");

  // A landing that arrives while a later keystroke's debounce is pending
  // leaves the box alone; that keystroke's submit is the next landing.
  const gate = deferred();
  holdLoader = gate.promise;
  await typeSearch("xyz");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(router.state.navigation.state).toBe("loading");
  await typeSearch("xyzw");
  holdLoader = null;
  await act(async () => {
    gate.resolve(undefined);
  });
  await flush();
  expect(urlParams().get("q")).toBe("xyz");
  expect(searchValue()).toBe("xyzw");
  await settleDebounce();
  expect(urlParams().get("q")).toBe("xyzw");
  expect(searchValue()).toBe("xyzw");
});

/**
 * Wait until the list has drawn its own progress, or the scrim has covered the
 * page. The scrim's delay is the shorter of the two, so progress in the list
 * with no scrim means that no scrim is coming.
 */
async function untilWaitShows(): Promise<void> {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      if (queryTestId("tab-pending") === null && queryTestId("navigation-progress") === null) {
        throw new Error("nothing says that the list is loading");
      }
    },
    { timeout: 4_000 },
  );
}

/** The wait stands in the list, and the page above it stays the person's. */
function expectWaitInList(): void {
  expect(queryTestId("navigation-progress")).toBeNull();
  expect(byTestId("members-lens").getAttribute("aria-busy")).toBe("true");
  expect(byTestId("members-lens").contains(byTestId("tab-pending"))).toBe(true);
}

it.each([
  { list: "Members", entry: "/org/members", tab: null },
  { list: "Invited", entry: "/org/members?tab=invites", tab: "invites" },
])(
  "keeps the focus and every letter in the $list search while slow results load",
  async ({ entry, tab }) => {
    await mountReadingUrl(entry, {}, HostUnderScrim);
    const gate = deferred();
    holdLoader = gate.promise;
    await typeSearch("pro");
    await untilWaitShows();
    expectWaitInList();
    expect(activeTestId()).toBe("org-members-search");

    await typeSearch("probe-pen");
    holdLoader = null;
    await act(async () => {
      gate.resolve(undefined);
    });
    await settleDebounce();
    expect(searchValue()).toBe("probe-pen");
    expect(activeTestId()).toBe("org-members-search");
    expect(urlParams().get("q")).toBe("probe-pen");
    expect(urlParams().get("tab")).toBe(tab);
    expect(byTestId("members-lens").getAttribute("aria-busy")).toBe("false");
  },
);

it("keeps the letters when the next search starts while an older answer is being drawn", async () => {
  // A slow part below the page makes React pause while it draws the older
  // answer. Enter is pressed in that pause, before the answer is on screen.
  let onScreen = "";
  let pressEnter: (() => void) | undefined;
  const SlowPart = () => {
    const { search } = useLocation();
    if (search === "?role=&q=pro" && pressEnter !== undefined) {
      queueMicrotask(pressEnter);
      pressEnter = undefined;
    }
    const until = performance.now() + 20;
    while (performance.now() < until);
    useLayoutEffect(() => {
      onScreen = search;
    });
    return null;
  };
  await mountReadingUrl("/org/members", {}, () => (
    <>
      <Host />
      <SlowPart />
      <SlowPart />
    </>
  ));
  const older = deferred();
  holdLoader = older.promise;
  await typeSearch("pro");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  const newer = deferred();
  holdLoader = newer.promise;
  await typeSearch("probe");
  const input = byTestId("org-members-search") as HTMLInputElement;
  let onScreenAtEnter: string | undefined;
  pressEnter = () => {
    onScreenAtEnter = onScreen;
    input.form?.requestSubmit();
  };
  // `act` draws in one go, so React's own scheduler has to do this drawing.
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    older.resolve(undefined);
    await vi.waitFor(() => expect(onScreen).toBe("?role=&q=pro"), { timeout: 4_000 });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  }
  expect(onScreenAtEnter).toBe("");
  expect(router.state.navigation.state).toBe("loading");
  expect(searchValue()).toBe("probe");

  await act(async () => {
    newer.resolve(undefined);
  });
  await flush();
  expect(urlParams().get("q")).toBe("probe");
  expect(searchValue()).toBe("probe");
});

it("searches once without a scrim on Enter during the typing delay", async () => {
  await mountReadingUrl("/org/members", {}, HostUnderScrim);
  reads = [];
  const gate = deferred();
  holdLoader = gate.promise;
  await typeSearch("pro");
  await act(async () => {
    (byTestId("org-members-search") as HTMLInputElement).form?.requestSubmit();
  });
  await untilWaitShows();
  expectWaitInList();
  await act(async () => {
    gate.resolve(undefined);
  });
  await settleDebounce();
  expect(reads).toEqual(["/org/members?role=&q=pro"]);
  expect(router.state.location.search).toBe("?role=&q=pro");
});

it("filters by role without a scrim and keeps the invites tab in the address", async () => {
  await mountReadingUrl("/org/members?tab=invites", {}, HostUnderScrim);
  const gate = deferred();
  holdLoader = gate.promise;
  await changeSelect("org-members-role-filter", "evaluator");
  await untilWaitShows();
  expectWaitInList();
  await act(async () => {
    gate.resolve(undefined);
  });
  await flush();
  expect(router.state.location.search).toBe("?tab=invites&role=evaluator&q=");
  // A new history entry, as the form made, and the page stays where it was scrolled.
  expect(router.state.historyAction).toBe("PUSH");
  expect(router.state.preventScrollReset).toBe(true);
});

it("draws no scrim when a word is changed and changed back within the typing delay", async () => {
  await mountReadingUrl("/org/members?role=&q=pro", {}, HostUnderScrim);
  reads = [];
  const gate = deferred();
  holdLoader = gate.promise;
  await typeSearch("prob");
  await typeSearch("pro");
  await untilWaitShows();
  expectWaitInList();
  expect(activeTestId()).toBe("org-members-search");
  await act(async () => {
    gate.resolve(undefined);
  });
  await flush();
  expect(reads).toEqual(["/org/members?role=&q=pro"]);
  expect(searchValue()).toBe("pro");
});

it("clears the field when pagination interrupts search and lands without q using location identity", async () => {
  // 60 members: three pages, so the page links render.
  await mountReadingUrl("/org/members", {
    members: { rows: MEMBER_ROWS, total: 60, memberCount: 60, adminCount: 1 },
  });
  const gate = deferred();
  holdLoader = gate.promise;
  await typeSearch("abc");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(router.state.navigation.state).toBe("loading");
  // The page link reads the CURRENT URL (no `q` yet), so its landing carries
  // the same empty `q` the page started with.
  const pageTwo = document.querySelector<HTMLAnchorElement>('nav a[href*="page=2"]');
  if (pageTwo === null) throw new Error("page 2 link missing");
  holdLoader = null;
  await act(async () => {
    pageTwo.click();
  });
  await act(async () => {
    gate.resolve(undefined);
  });
  await flush();
  expect(urlParams().get("page")).toBe("2");
  expect(urlParams().get("q")).toBeNull();
  expect(searchValue()).toBe("");
});

it("immediately sends pending search with the reviewer filter and preserves selection across navigation", async () => {
  await mountReadingUrl("/org/members?tab=invites");
  const gate = deferred();
  holdLoader = gate.promise;
  // A search still in its debounce rides the select's immediate submit.
  await typeSearch("ab");
  await changeSelect("org-members-role-filter", "evaluator");
  expect(router.state.navigation.state).toBe("loading");
  expect(selectValue("org-members-role-filter")).toBe("evaluator");
  holdLoader = null;
  await act(async () => {
    gate.resolve(undefined);
  });
  await flush();
  expect(urlParams().get("role")).toBe("evaluator");
  expect(urlParams().get("q")).toBe("ab");
  expect(urlParams().get("tab")).toBe("invites");
  expect(selectValue("org-members-role-filter")).toBe("evaluator");
  expect(searchValue()).toBe("ab");
  // The dropped debounce fires no second navigation.
  const landed = router.state.location.search;
  await settleDebounce();
  expect(router.state.location.search).toBe(landed);
});

it("distinguishes filtered empty invitations from no outstanding invitations", async () => {
  await mount(
    loaderData({
      tab: "invites",
      role: "evaluator",
      invites: { rows: [], total: 0, pendingCount: 2 },
    }),
  );
  expect(byTestId("org-invites-empty").textContent).toContain("該当する招待はありません。");
  expect(byTestId("org-members-tab-invites").textContent).toBe("招待中2");

  act(() => {
    root.unmount();
  });
  container.remove();

  await mount(loaderData({ tab: "invites" }));
  expect(byTestId("org-invites-empty").textContent).toContain("受諾を待っている招待はありません。");
  expect(byTestId("org-invites-empty").textContent).not.toContain("該当する招待はありません。");
});

it("starts member rows with personChip photos or initials", async () => {
  await mount();
  const adminRow = byTestId(`org-member-${ADMIN_ID}`);
  const adminImage = adminRow.querySelector('[data-testid="person-chip-image"]');
  expect(adminImage?.getAttribute("src")).toBe("https://cdn.example/admin.webp");
  expect(adminRow.querySelector('[data-testid="person-chip-initial"]')).toBeNull();
  const memberRow = byTestId(`org-member-${MEMBER_ID}`);
  expect(memberRow.querySelector('[data-testid="person-chip-image"]')).toBeNull();
  expect(memberRow.querySelector('[data-testid="person-chip-initial"]')?.textContent).toBe("I");
  // The 2-line name block keeps the full name bare (no honorific).
  expect(memberRow.textContent).not.toContain("さん");
});

it("sends multiline invitations together, opens pending invitations with a success toast and reports failures without URLs", async () => {
  await mount();

  await openInviteModal(" a@example.com \n\nb@example.com\n");
  responses.push({
    ok: true,
    bulk: {
      created: 2,
      mailed: 2,
      failures: [{ email: "taken@example.com", message: "Already on staff." }],
    },
  });
  await click("org-invite-submit");
  await flush();

  expect(received[0]).toEqual({
    intent: "bulkInvite",
    emails: " a@example.com \n\nb@example.com\n",
    role: "member",
  });
  // One completion toast; every created invitation was mailed, so the
  // sentence says "sent". No URL card, no URL anywhere on the page.
  expect(toasts("2件の招待を送信しました。")).toHaveLength(1);
  expect(container.textContent).not.toContain("/org/invite");
  // Refused entries ride the error banner under the failures heading.
  expect(byTestId("org-members-error").contains(byTestId("org-invite-failures"))).toBe(true);
  expect(byTestId("org-invite-failures").textContent).toContain(jaOrg.members.bulkFailedHeading);
  expect(byTestId("org-invite-failures").textContent).toContain("taken@example.com");
  expect(byTestId("org-invite-failures").textContent).toContain("Already on staff.");
  expect(router.state.location.search).toBe("?tab=invites");
  expect(queryTestId("org-invite-modal")).toBeNull();
});

it("reports creation on delivery failures but stays silent on the same tab when all recipients are rejected", async () => {
  await mount();

  await openInviteModal("a@example.com\nb@example.com");
  responses.push({ ok: true, bulk: { created: 2, mailed: 1, failures: [] } });
  await click("org-invite-submit");
  await flush();
  expect(toasts("2件の招待を作成しました。")).toHaveLength(1);
  expect(toasts("送信しました")).toHaveLength(0);
  expect(router.state.location.search).toBe("?tab=invites");

  // Everything refused: the modal closes, the banner lists the addresses,
  // the tab stays where it was (nothing landed on the invites tab).
  await act(async () => {
    router.navigate("/org/members");
  });
  await flush();
  await openInviteModal("taken@example.com");
  responses.push({
    ok: true,
    bulk: {
      created: 0,
      mailed: 0,
      failures: [{ email: "taken@example.com", message: "Already on staff." }],
    },
  });
  await click("org-invite-submit");
  await flush();
  expect(router.state.location.search).toBe("");
  expect(queryTestId("org-invite-modal")).toBeNull();
  expect(byTestId("org-invite-failures").textContent).toContain("taken@example.com");
  expect(toasts("招待を")).toHaveLength(1); // only the earlier "2件の招待を作成しました。"
});

it("opens pending duplicates without creation and confirms replaceInvite only for different roles before clearing the banner (D-218/D-219)", async () => {
  await mount();
  await openInviteModal("same@example.com\nother@example.com");
  responses.push({
    ok: true,
    bulk: {
      created: 0,
      mailed: 0,
      failures: [
        {
          email: "same@example.com",
          message: "An invitation is pending for this email address.",
          pending: { invitationId: "inv-same", role: "member", requestedRole: "member" },
        },
        {
          email: "other@example.com",
          message: "An invitation is pending for this email address.",
          pending: { invitationId: "inv-other", role: "evaluator", requestedRole: "member" },
        },
      ],
    },
  });
  await click("org-invite-submit");
  await flush();
  // Nothing created, yet the landing is the invites tab: the band's rows
  // are in view under it. No toast (the toast counts creations).
  expect(router.state.location.search).toBe("?tab=invites");
  expect(toasts("招待を")).toHaveLength(0);
  expect(queryTestId("org-invite-modal")).toBeNull();
  const band = byTestId("org-invite-failures");
  const failures = Array.from(band.querySelectorAll("li"), (li) =>
    Array.from(li.querySelectorAll("span.block + span"), (message) => [
      message.previousElementSibling?.textContent,
      message.textContent,
    ]),
  ).flat();
  expect(failures).toContainEqual([
    "same@example.com",
    "An invitation is pending for this email address.",
  ]);
  expect(queryTestId("org-invite-replace-inv-same")).toBeNull();
  expect(failures).toContainEqual(["other@example.com", "「評価者」で招待中です。"]);
  const trigger = byTestId("org-invite-replace-inv-other");
  expect(trigger.textContent).toBe("「メンバー」に変更して招待し直す");
  expect(queryTestId("org-invite-replace-confirm-inv-other")).toBeNull();
  await click("org-invite-replace-inv-other");
  await flush();
  // Pressed while the modal's close was still settling: the face and its
  // trigger outlive the page settling.
  await pageSettled();
  expect(byTestId("org-invite-replace-inv-other")).toBe(trigger);
  // The face (a portal dialog) names the address and both roles; the
  // confirm is described by that note.
  const face = document.querySelector<HTMLElement>("[data-confirm-popover]");
  expect(face?.getAttribute("aria-label")).toBe("「メンバー」に変更して招待し直す");
  expect(document.getElementById("org-invite-replace-note-inv-other")?.textContent).toBe(
    "other@example.comへの招待を「評価者」から「メンバー」に変えて送り直します。前の招待URLは使えなくなります。",
  );
  const confirm = byTestId("org-invite-replace-confirm-inv-other");
  expect(confirm.getAttribute("aria-describedby")).toBe("org-invite-replace-note-inv-other");
  expect(face?.querySelector("[data-confirm-popover-cancel]")?.textContent).toBe("キャンセル");
  responses.push({ ok: true, intent: "replaceInvite" });
  await click("org-invite-replace-confirm-inv-other");
  await flush();
  expect(received.at(-1)).toEqual({
    intent: "replaceInvite",
    invitationId: "inv-other",
    role: "member",
  });
  expect(toasts("招待し直しました。")).toHaveLength(1);
  // The rail's completion replaced the bulk response: the band is gone.
  expect(queryTestId("org-invite-failures")).toBeNull();
  expect(document.querySelector("[data-confirm-popover]")).toBeNull();
});

function expectBusy(testId: string): void {
  const control = byTestId(testId) as HTMLButtonElement;
  expect(control.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(control)).toBe(true);
}

/** A hand or field on the same rail while another send runs: disabled, no spinner. */
function expectHeld(testId: string): void {
  const control = byTestId(testId) as HTMLButtonElement;
  expect(control.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(control)).toBe(true);
}

/** The idle face: pressable, no spinner. */
function expectIdle(testId: string): void {
  const control = byTestId(testId) as HTMLButtonElement;
  expect(control.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(control)).toBe(false);
}

it("disables peer controls, marks only invitation submission busy and sends one POST before closing with one toast", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  await openInviteModal("a@example.com");
  await click("org-invite-submit");
  expect(received).toHaveLength(1);
  expectBusy("org-invite-submit");
  expectHeld("org-invite-emails");
  expectHeld("org-invite-role");
  expectHeld("org-invite-csv");
  expectHeld(`org-member-menu-${MEMBER_ID}`);
  expectHeld(`org-member-role-select-${MEMBER_ID}`);
  // The second press lands on the disabled button: no click, one arrival.
  await click("org-invite-submit");
  expect(received).toHaveLength(1);

  pending.resolve({ ok: true, bulk: { created: 1, mailed: 1, failures: [] } });
  await flush();
  expect(queryTestId("org-invite-modal")).toBeNull();
  expect(toasts("1件の招待を送信しました。")).toHaveLength(1);
  expectIdle(`org-member-menu-${MEMBER_ID}`);
  expectIdle(`org-member-role-select-${MEMBER_ID}`);
  expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(0);
});

it("disables the staged role selector without a spinner and marks only the confirmed removal row busy until one toast", async () => {
  // Two admins: both rows carry a select and a menu.
  await mount(
    loaderData({
      members: { rows: MEMBER_ROWS, total: 2, memberCount: 2, adminCount: 2 },
    }),
  );
  const pendingRole = deferred();
  responses.push(pendingRole.promise);

  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "evaluator");
  await click(`org-member-role-confirm-${MEMBER_ID}`);
  expect(received).toHaveLength(1);
  expect(queryTestId(`org-member-role-question-${MEMBER_ID}`)).toBeNull();
  expectHeld(`org-member-role-select-${MEMBER_ID}`);
  expect(selectValue(`org-member-role-select-${MEMBER_ID}`)).toBe("evaluator");
  expectHeld(`org-member-menu-${MEMBER_ID}`);
  expectHeld(`org-member-menu-${ADMIN_ID}`);
  // The select has no seat for a spinner (D-254): nothing on the page spins.
  expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(0);
  pendingRole.resolve({ ok: true, intent: "changeRole" });
  await flush();
  expect(toasts(jaOrg.members.roleChangedNote)).toHaveLength(1);
  expectIdle(`org-member-role-select-${MEMBER_ID}`);

  const pendingRemove = deferred();
  responses.push(pendingRemove.promise);
  await openMenu(`org-member-menu-${MEMBER_ID}`);
  await click(`org-member-remove-${MEMBER_ID}`);
  await click(`org-member-remove-confirm-${MEMBER_ID}`);
  expect(received).toHaveLength(2);
  // Selecting closed the menu; the row's ⋯ is the hand left standing.
  expect(queryTestId(`org-member-remove-confirm-${MEMBER_ID}`)).toBeNull();
  expectBusy(`org-member-menu-${MEMBER_ID}`);
  expectHeld(`org-member-menu-${ADMIN_ID}`);
  expectHeld(`org-member-role-select-${ADMIN_ID}`);
  pendingRemove.resolve({ ok: true, intent: "remove" });
  await flush();
  expect(toasts(jaOrg.members.removedNote)).toHaveLength(1);
  expectIdle(`org-member-menu-${MEMBER_ID}`);
  expectIdle(`org-member-menu-${ADMIN_ID}`);
});

it("moves menu focus to the tab heading when member removal or invitation revocation removes the row", async () => {
  const members = loaderData({
    members: { rows: MEMBER_ROWS, total: 2, memberCount: 2, adminCount: 2 },
  });
  await mount(members);
  const pendingRemove = deferred();
  responses.push(pendingRemove.promise);
  await openMenu(`org-member-menu-${MEMBER_ID}`);
  await click(`org-member-remove-${MEMBER_ID}`);
  await click(`org-member-remove-confirm-${MEMBER_ID}`);
  await flush();
  // The closed menu handed its focus to the ⋯, which spins for the send.
  expect(document.activeElement).toBe(byTestId(`org-member-menu-${MEMBER_ID}`));
  // The answer's read no longer carries the row.
  Object.assign(members, {
    members: {
      rows: MEMBER_ROWS.filter((row) => row.personId !== MEMBER_ID),
      total: 1,
      memberCount: 1,
      adminCount: 1,
    },
  });
  pendingRemove.resolve({ ok: true, intent: "remove" });
  await flush();
  expect(queryTestId(`org-member-menu-${MEMBER_ID}`)).toBeNull();
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(byTestId("org-tab-heading"));
  act(() => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();

  const invites = invitesTabData();
  await mount(invites);
  const pendingRevoke = deferred();
  responses.push(pendingRevoke.promise);
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-revoke-${INVITE_ID}`);
  await click(`org-invite-revoke-confirm-${INVITE_ID}`);
  await flush();
  expect(document.activeElement).toBe(byTestId(`org-invite-menu-${INVITE_ID}`));
  Object.assign(invites, { invites: { rows: [], total: 0, pendingCount: 0 } });
  pendingRevoke.resolve({ ok: true, intent: "revokeInvite" });
  await flush();
  expect(queryTestId(`org-invite-menu-${INVITE_ID}`)).toBeNull();
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(byTestId("org-tab-heading"));
});

it("marks the row menu busy on revocation and the closed popover trigger busy on reinvitation", async () => {
  await mount(invitesTabData());
  const pendingRevoke = deferred();
  responses.push(pendingRevoke.promise);

  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-revoke-${INVITE_ID}`);
  await click(`org-invite-revoke-confirm-${INVITE_ID}`);
  expect(received).toEqual([{ intent: "revokeInvite", invitationId: INVITE_ID }]);
  expect(queryTestId(`org-invite-revoke-confirm-${INVITE_ID}`)).toBeNull();
  expectBusy(`org-invite-menu-${INVITE_ID}`);
  pendingRevoke.resolve({ ok: true, intent: "revokeInvite" });
  await flush();
  expect(toasts(jaOrg.members.revokedNote)).toHaveLength(1);
  expectIdle(`org-invite-menu-${INVITE_ID}`);

  // A pending address under another role: the band's replace popover.
  responses.push({
    ok: true,
    bulk: {
      created: 0,
      mailed: 0,
      failures: [
        {
          email: "other@example.com",
          message: "An invitation is pending for this email address.",
          pending: { invitationId: "inv-other", role: "evaluator", requestedRole: "member" },
        },
      ],
    },
  });
  await openInviteModal("other@example.com");
  await click("org-invite-submit");
  await flush();
  const pendingReplace = deferred();
  responses.push(pendingReplace.promise);
  await click("org-invite-replace-inv-other");
  await flush();
  await click("org-invite-replace-confirm-inv-other");
  expect(received.at(-1)).toMatchObject({ intent: "replaceInvite", invitationId: "inv-other" });
  expect(document.querySelector("[data-confirm-popover]")).toBeNull();
  expectBusy("org-invite-replace-inv-other");
  expectHeld(`org-invite-menu-${INVITE_ID}`);
  pendingReplace.resolve({ ok: true, intent: "replaceInvite" });
  await flush();
  expect(toasts("招待し直しました。")).toHaveLength(1);
  expect(queryTestId("org-invite-failures")).toBeNull();
  expectIdle(`org-invite-menu-${INVITE_ID}`);
});

it("rejects empty text locally with a modal error before submission (AC-web7)", async () => {
  await mount();
  await openInviteModal("   \n ");
  await click("org-invite-submit");
  await flush();
  expect(received).toHaveLength(0);
  expect(byTestId("org-invite-modal-error").textContent).toBe(jaOrg.members.bulkEmptyError);
  expect(queryTestId("org-invite-modal")).toBeTruthy();
});

it("submits only valid CSV entries and keeps invalid rows visible in the modal (AC-web8)", async () => {
  await mount();
  await openInviteModal("");
  responses.push({ ok: true, bulk: { created: 1, mailed: 0, failures: [] } });
  await chooseCsvFile(
    ["メール,ロール", "ok@example.com,メンバー", "broken-line", "x@example.com,オーナー"].join(
      "\n",
    ),
  );

  // Only the valid row rides the entries JSON.
  expect(received).toHaveLength(1);
  expect(JSON.parse(String(received[0]?.entries))).toEqual([
    { email: "ok@example.com", role: "member" },
  ]);
  // The refused lines stay presented in the OPEN modal, line numbers named.
  expect(queryTestId("org-invite-modal")).toBeTruthy();
  const csvErrors = byTestId("org-invite-csv-errors").textContent ?? "";
  expect(csvErrors).toContain("broken-line");
  expect(csvErrors).toContain("x@example.com,オーナー");
  expect(csvErrors).toContain(jaOrg.members.csvReasonEmail);
  expect(csvErrors).toContain(jaOrg.members.csvReasonRole);
});

it("opens pending invitations with only an error banner and no toast for suppressed email (ADR-0124)", async () => {
  await mount();

  await openInviteModal("new-staff@example.com");
  responses.push({
    ok: true,
    bulk: { created: 1, mailed: 0, failures: [] },
    error: "Cannot send to this address.",
  });
  await click("org-invite-submit");
  await flush();

  expect(byTestId("org-members-error").textContent).toBe("Cannot send to this address.");
  expect(router.state.location.search).toBe("?tab=invites");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

const INVITE_ID = "33333333-3333-4333-8333-333333333333";
const LEGACY_INVITE_ID = "44444444-4444-4444-8444-444444444444";

/** The invites tab with one copyable row and one row from before the seal (or expired). */
function invitesTabData(): LoaderData {
  return loaderData({
    tab: "invites",
    invites: {
      rows: [
        {
          invitationId: INVITE_ID,
          email: "pending@example.com",
          role: "member",
          invitedAt: "2026-08-01T00:00:00.000Z",
          copyable: true,
          expiresAt: "2026-08-08T00:00:00.000Z",
          expired: false,
        },
        {
          invitationId: LEGACY_INVITE_ID,
          email: "legacy@example.com",
          role: "evaluator",
          invitedAt: "2026-07-01T00:00:00.000Z",
          copyable: false,
          expiresAt: "2026-07-08T00:00:00.000Z",
          expired: false,
        },
      ],
      total: 2,
      pendingCount: 2,
    },
  });
}

/** Stub the copy wire and the clipboard; returns the recorders. */
function stubCopyWire(
  response: { status: number; body: unknown },
  clipboard?: { reject: boolean },
) {
  const fetchMock = vi.fn(async () => {
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const writeText = vi.fn(async (_text: string) => {
    if (clipboard?.reject === true) throw new DOMException("denied", "NotAllowedError");
  });
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return { fetchMock, writeText };
}

it("offers resend and revoke plus URL copying only for copyable invitations", async () => {
  await mount(invitesTabData());
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  const items = Array.from(document.querySelectorAll<HTMLElement>("[role='menuitem']"));
  expect(items.map((item) => item.textContent)).toEqual([
    jaOrg.members.copyUrlMenuItem,
    jaOrg.members.resendMenuItem,
    jaOrg.members.revokeMenuItem,
  ]);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await flush();
  await openMenu(`org-invite-menu-${LEGACY_INVITE_ID}`);
  const legacyItems = Array.from(document.querySelectorAll<HTMLElement>("[role='menuitem']"));
  expect(legacyItems.map((item) => item.textContent)).toEqual([
    jaOrg.members.resendMenuItem,
    jaOrg.members.revokeMenuItem,
  ]);
  expect(queryTestId(`org-invite-copy-${LEGACY_INVITE_ID}`)).toBeNull();
});

const EXPIRED_INVITE_ID = "55555555-5555-4555-8555-555555555555";

/** One live copyable row and one row the server judged past its expiry. */
function expiredInvitesTabData(): LoaderData {
  return loaderData({
    tab: "invites",
    invites: {
      rows: [
        {
          invitationId: INVITE_ID,
          email: "pending@example.com",
          role: "member",
          invitedAt: "2026-08-01T00:00:00.000Z",
          copyable: true,
          expiresAt: "2026-08-08T00:00:00.000Z",
          expired: false,
        },
        {
          invitationId: EXPIRED_INVITE_ID,
          email: "stale@example.com",
          role: "evaluator",
          invitedAt: "2026-07-01T00:00:00.000Z",
          copyable: false,
          // The browser's clock never judges: this instant is far in the
          // future, and the row still wears the chip because the server
          // said `expired`.
          expiresAt: "2999-01-01T00:00:00.000Z",
          expired: true,
        },
      ],
      total: 2,
      pendingCount: 2,
    },
  });
}

/** The row's cells in DOM order: email, role, invitation date, expiry date, actions. */
function inviteCells(invitationId: string): HTMLTableCellElement[] {
  return Array.from(byTestId(`org-invite-${invitationId}`).querySelectorAll("td"));
}

it("shows five invitation columns and replaces the expiry date with a muted expired badge when appropriate", async () => {
  await mount(expiredInvitesTabData());
  const heads = Array.from(byTestId("org-invites-table").querySelectorAll("th"));
  expect(heads.map((head) => head.textContent)).toEqual([
    jaOrg.members.colEmail,
    jaOrg.members.colRole,
    jaOrg.members.colInvitedAt,
    jaOrg.members.colExpiresAt,
    jaOrg.members.colActions,
  ]);
  // The live row: the expiry's date in the expiry column, no chip anywhere on it.
  const live = inviteCells(INVITE_ID);
  expect(live).toHaveLength(5);
  expect(live[3]?.textContent).toBe(` · ${jaOrg.members.colExpiresAt} 2026/08/08`);
  expect(queryTestId(`org-invite-expired-${INVITE_ID}`)).toBeNull();
  expect(byTestId(`org-invite-${INVITE_ID}`).textContent).not.toContain(jaOrg.members.expiredChip);
  // The expired row: the chip in the date's seat, and no date at all.
  const expired = inviteCells(EXPIRED_INVITE_ID);
  const chip = byTestId(`org-invite-expired-${EXPIRED_INVITE_ID}`);
  expect(expired[3]?.contains(chip)).toBe(true);
  expect(chip.textContent).toBe(jaOrg.members.expiredChip);
  expect(expired[3]?.textContent).toBe(` · ${jaOrg.members.expiredChip}`);
  expect(expired[3]?.textContent).not.toMatch(/\d{4}\//);
  // §5's weak closed face: no ground, the soft outline, muted text — never
  // the error crimson nor the amber record.
  const chipClasses = chip.className.split(/\s+/);
  expect(chipClasses).toEqual(expect.arrayContaining(["border-border-soft", "text-fg-muted"]));
  expect(chip.className).not.toMatch(/error|amber|bg-/);
});

it("keeps resend and revoke without Copy on expired rows and adds Copy for live sealed rows", async () => {
  await mount(expiredInvitesTabData());
  await openMenu(`org-invite-menu-${EXPIRED_INVITE_ID}`);
  const expiredItems = Array.from(document.querySelectorAll<HTMLElement>("[role='menuitem']"));
  expect(expiredItems.map((item) => item.textContent)).toEqual([
    "新しいURLで招待を再送信",
    "招待を取り消す",
  ]);
  expect(queryTestId(`org-invite-copy-${EXPIRED_INVITE_ID}`)).toBeNull();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await flush();
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  const liveItems = Array.from(document.querySelectorAll<HTMLElement>("[role='menuitem']"));
  expect(liveItems.map((item) => item.textContent)).toEqual([
    "招待URLをコピー",
    "新しいURLで招待を再送信",
    "招待を取り消す",
  ]);
});

it("adapts to container width and keeps non-email headers and cells on one line in column layout", async () => {
  await mount(expiredInvitesTabData());
  const table = byTestId("org-invites-table");
  // The table cannot ask its own width: the box is its parent.
  expect(table.parentElement).toBe(byTestId("org-invites-box"));
  expect(byTestId("org-invites-box").className.split(/\s+/)).toEqual(["@container"]);
  expect(table.className.split(/\s+/)).toContain("@max-2xl:block");
  expect(table.querySelector("thead")?.className.split(/\s+/)).toContain("@max-2xl:hidden");
  const oneLine = "@2xl:whitespace-nowrap";
  const heads = Array.from(table.querySelectorAll("th"));
  expect(heads.map((head) => head.className.split(/\s+/).includes(oneLine))).toEqual([
    true,
    true,
    true,
    true,
    false,
  ]);
  for (const id of [INVITE_ID, EXPIRED_INVITE_ID]) {
    const cells = inviteCells(id);
    // The address is the one cell that gives way; the menu's button holds its own line.
    expect(cells.map((cell) => cell.className.split(/\s+/).includes(oneLine))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
  }
  // No viewport boundary is left on the table.
  expect(byTestId("org-invites-box").innerHTML).not.toMatch(/(?:^|[\s"])(?:max-)?sm:/);
});

it("uses secondary date styling and a wrapping stacked-only label before expiry dates or badges on narrow screens", async () => {
  await mount(expiredInvitesTabData());
  for (const id of [INVITE_ID, EXPIRED_INVITE_ID]) {
    const [, , invitedAt, expiresAt] = inviteCells(id);
    if (invitedAt === undefined || expiresAt === undefined) throw new Error("cells missing");
    // The same fact-line step as the invitation date (`NARROW_INVITE_META_CLASSES`).
    for (const step of ["@max-2xl:text-fg-muted", "@max-2xl:text-meta"]) {
      expect(invitedAt.className).toContain(step);
      expect(expiresAt.className).toContain(step);
    }
    // Under the invitation date, at its left edge, on the next line.
    expect(expiresAt.className).toContain("@max-2xl:col-start-2");
    expect(expiresAt.className).toContain("@max-2xl:row-start-3");
    // Each lead keeps its leading space and can wrap between its words.
    for (const [cell, lead] of [
      [invitedAt, byTestId(`org-invite-invited-at-label-${id}`)],
      [expiresAt, byTestId(`org-invite-expires-at-label-${id}`)],
    ] as const) {
      const leadClasses = lead.className.split(/\s+/);
      expect(leadClasses).toEqual(expect.arrayContaining(["whitespace-pre-wrap", "@2xl:hidden"]));
      expect(leadClasses).not.toContain("whitespace-pre");
      expect(cell.firstElementChild).toBe(lead);
    }
  }
  // A date is one box in the stack: it moves to the next line whole before it breaks.
  const dateBox = (lead: HTMLElement): Element => {
    const box = lead.nextElementSibling;
    if (box === null) throw new Error("no element after the lead");
    expect(box.className.split(/\s+/)).toEqual(["@max-2xl:inline-block", "@max-2xl:max-w-full"]);
    expect(box.parentElement?.lastElementChild).toBe(box);
    return box;
  };
  for (const id of [INVITE_ID, EXPIRED_INVITE_ID]) {
    const invited = dateBox(byTestId(`org-invite-invited-at-label-${id}`));
    expect(invited.textContent).toMatch(/^\d{4}\/\d{1,2}\/\d{1,2}$/);
    const [, , invitedAt] = inviteCells(id);
    expect(invitedAt?.textContent).toBe(` · ${jaOrg.members.colInvitedAt} ${invited.textContent}`);
  }
  const liveExpiry = dateBox(byTestId(`org-invite-expires-at-label-${INVITE_ID}`));
  expect(liveExpiry.textContent).toMatch(/^\d{4}\/\d{1,2}\/\d{1,2}$/);
  // The expired row's chip stands in the date's seat: no date box there.
  const expiredCell = inviteCells(EXPIRED_INVITE_ID)[3];
  const expiredNext = byTestId(
    `org-invite-expires-at-label-${EXPIRED_INVITE_ID}`,
  ).nextElementSibling;
  expect(expiredNext?.textContent).toBe(jaOrg.members.expiredChip);
  expect(expiredCell?.querySelector(".\\@max-2xl\\:inline-block")).toBeNull();
  // The live row names the column where its head is gone; the expired row's
  // chip says “Expired” without repeating the column title.
  expect(byTestId(`org-invite-expires-at-label-${INVITE_ID}`).textContent).toBe(
    ` · ${jaOrg.members.colExpiresAt} `,
  );
  expect(byTestId(`org-invite-expires-at-label-${EXPIRED_INVITE_ID}`).textContent).toBe(" · ");
  expect(byTestId(`org-invite-invited-at-label-${INVITE_ID}`).textContent).toBe(
    ` · ${jaOrg.members.colInvitedAt} `,
  );
});

it("constrains member and invitation filters to the row and 224px inputs to the form", async () => {
  for (const data of [undefined, invitesTabData()]) {
    if (data === undefined) await mount();
    else await mount(data);
    const search = byTestId("org-members-search");
    expect(search.className.split(/\s+/)).toEqual(expect.arrayContaining(["w-56", "max-w-full"]));
    const form = search.closest("form");
    expect(form?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["ml-auto", "flex", "max-w-full", "flex-wrap"]),
    );
    expect(form?.contains(byTestId("org-members-role-filter"))).toBe(true);
    act(() => {
      root.unmount();
    });
    container.remove();
  }
});

it("posts to copy the same invitation URL twice and confirms clipboard writes with a toast", async () => {
  const { fetchMock, writeText } = stubCopyWire({
    status: 200,
    body: { inviteUrl: "https://example.com/org/invite?token=same-token" },
  });
  await mount(invitesTabData());
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-copy-${INVITE_ID}`);
  await flush();
  // A form-encoded POST (the root content-type gate admits only form media types).
  expect(fetchMock).toHaveBeenCalledWith(
    `/org/members/invitations/${INVITE_ID}/url`,
    expect.objectContaining({ method: "POST", body: expect.any(URLSearchParams) }),
  );
  expect(writeText).toHaveBeenCalledWith("https://example.com/org/invite?token=same-token");
  expect(toasts(jaOrg.members.copiedNote)).toHaveLength(1);
  // Nothing went out on the fetcher rail, and the URL is not on the page.
  expect(received).toHaveLength(0);
  expect(container.textContent).not.toContain("same-token");
  expect(queryTestId("org-members-error")).toBeNull();

  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-copy-${INVITE_ID}`);
  await flush();
  expect(writeText).toHaveBeenNthCalledWith(2, "https://example.com/org/invite?token=same-token");
});

it("shows server copy errors or common:error.message on clipboard failure without a toast", async () => {
  stubCopyWire({
    status: 400,
    body: { error: "The invitation URL cannot be retrieved. Re-send the invitation." },
  });
  await mount(invitesTabData());
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-copy-${INVITE_ID}`);
  await flush();
  expect(byTestId("org-members-error").textContent).toBe(
    "The invitation URL cannot be retrieved. Re-send the invitation.",
  );
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);

  // The clipboard itself refusing (permission, focus) is the generic sentence.
  const { writeText } = stubCopyWire(
    { status: 200, body: { inviteUrl: "https://example.com/org/invite?token=ok" } },
    { reject: true },
  );
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-copy-${INVITE_ID}`);
  await flush();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(byTestId("org-members-error").textContent).toBe(jaCommon.error.message);
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);

  // The next rail completion clears the copy's refusal.
  responses.push({ ok: true, intent: "revokeInvite" });
  await openMenu(`org-invite-menu-${LEGACY_INVITE_ID}`);
  await click(`org-invite-revoke-${LEGACY_INVITE_ID}`);
  await click(`org-invite-revoke-confirm-${LEGACY_INVITE_ID}`);
  await flush();
  expect(queryTestId("org-members-error")).toBeNull();
});

it("confirms resend without showing a URL and revokes through two-step menu confirmation (AC-web10)", async () => {
  await mount(invitesTabData());

  responses.push({ ok: true, intent: "resendInvite" });
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-resend-${INVITE_ID}`);
  await flush();
  expect(received[0]).toEqual({ intent: "resendInvite", invitationId: INVITE_ID });
  expect(toasts(jaOrg.members.resentNote)).toHaveLength(1);
  expect(container.textContent).not.toContain("/org/invite");

  // A suppressed address on resend: the banner, no toast.
  responses.push({
    ok: true,
    intent: "resendInvite",
    error: "Cannot send to this address.",
  });
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-resend-${INVITE_ID}`);
  await flush();
  expect(byTestId("org-members-error").textContent).toBe("Cannot send to this address.");
  expect(toasts(jaOrg.members.resentNote)).toHaveLength(1);

  // Revoke, step one: the menu stays open on the note naming the address
  // and the dead URL; nothing went out. “Cancel” closes it, still nothing.
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-revoke-${INVITE_ID}`);
  expect(received).toHaveLength(2);
  expect(byTestId(`org-invite-revoke-note-${INVITE_ID}`).textContent).toBe(
    "pending@example.comへの招待を取り消します。送った招待URLは使えなくなります。",
  );
  expect(byTestId(`org-invite-revoke-confirm-${INVITE_ID}`).textContent).toBe(
    jaOrg.members.revokeConfirm,
  );
  await click(`org-invite-revoke-cancel-${INVITE_ID}`);
  await flush();
  expect(received).toHaveLength(2);
  expect(queryTestId(`org-invite-revoke-confirm-${INVITE_ID}`)).toBeNull();
  expect(toasts(jaOrg.members.revokedNote)).toHaveLength(0);

  // Step two: the confirm sends the discrete verb — one completion toast.
  responses.push({ ok: true, intent: "revokeInvite" });
  await openMenu(`org-invite-menu-${INVITE_ID}`);
  await click(`org-invite-revoke-${INVITE_ID}`);
  await click(`org-invite-revoke-confirm-${INVITE_ID}`);
  await flush();
  expect(received[2]).toEqual({ intent: "revokeInvite", invitationId: INVITE_ID });
  expect(toasts(jaOrg.members.revokedNote)).toHaveLength(1);
  expect(queryTestId(`org-invite-revoke-confirm-${INVITE_ID}`)).toBeNull();
});

it("keeps the active POST and sends only one request despite repeated saves", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "evaluator");
  await click(`org-member-role-confirm-${MEMBER_ID}`);
  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "admin");
  await click(`org-member-role-confirm-${MEMBER_ID}`);
  expect(received).toHaveLength(1);

  // The in-flight POST completes intact — its toast is the proof it was
  // never aborted by the rapid re-confirm, whose question stays open.
  pending.resolve({ ok: true, intent: "changeRole" });
  await flush();
  expect(received).toHaveLength(1);
  expect(toasts(jaOrg.members.roleChangedNote)).toHaveLength(1);
  expect(byTestId(`org-member-role-question-${MEMBER_ID}`)).toBeTruthy();

  // The rail is idle again: the standing question confirms normally.
  responses.push({ ok: true, intent: "changeRole" });
  await click(`org-member-role-confirm-${MEMBER_ID}`);
  await flush();
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({ intent: "changeRole", personId: MEMBER_ID, role: "admin" });
});

it("shows rejected recipients in the same banner without URLs from actionData alone", () => {
  const Stub = createRoutesStub([
    {
      path: "/org/members",
      Component: () => (
        <OrgMembersPage
          {...({
            loaderData: loaderData(),
            actionData: {
              ok: true,
              bulk: {
                created: 1,
                mailed: 0,
                failures: [{ email: "taken@example.com", message: "Already on staff." }],
              },
            },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/members"]} />
    </I18nextProvider>,
  );
  expect(markup).toContain('data-testid="org-members-error"');
  expect(markup).toContain('data-testid="org-invite-failures"');
  expect(markup).toContain("taken@example.com");
  expect(markup).not.toContain("/org/invite");
});

function pagedMarkup(overrides: Record<string, unknown>, entry = "/org/members"): string {
  const PagedStub = createRoutesStub([
    {
      path: "/org/members",
      Component: () => (
        <OrgMembersPage
          {...({ loaderData: loaderData(overrides) } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <PagedStub initialEntries={[entry]} />
    </I18nextProvider>,
  );
}

/** The markup's order of the range line, the table and the numbered nav. */
function bundleOrder(markup: string, table: string): number[] {
  return [
    'data-testid="pagination-range"',
    `data-testid="${table}"`,
    'aria-label="ページ送り"',
  ].map((needle) => markup.indexOf(needle));
}

const PAGED_INVITE_ROWS = [
  {
    invitationId: "00000000-0000-0000-0000-0000000000a1",
    email: "pending@example.com",
    role: "member",
    invitedAt: "2026-07-01T00:00:00.000Z",
    copyable: true,
    expiresAt: "2026-07-08T00:00:00.000Z",
    expired: false,
  },
];

describe("numbered pagination (AC5)", () => {
  it("places the range before members and numbered navigation with aria-current afterward", () => {
    const markup = pagedMarkup(
      {
        page: 2,
        members: { rows: MEMBER_ROWS, total: 45, memberCount: 45, adminCount: 1 },
      },
      "/org/members?page=2",
    );
    expect(markup).toContain("45件中21〜22件");
    const [range, table, nav] = bundleOrder(markup, "org-members-table");
    expect(range).toBeGreaterThan(-1);
    expect(range).toBeLessThan(table as number);
    expect(table).toBeLessThan(nav as number);
    expect(markup).toMatch(/<a[^>]*aria-current="page"[^>]*>2<\/a>/);
    expect(markup).toMatch(/<a[^>]*href="\/org\/members\?page=3"[^>]*>3<\/a>/);
    // Page 1 is the bare URL.
    expect(markup).toMatch(/<a[^>]*href="\/org\/members"[^>]*>1<\/a>/);
    // Goes in the pull request that supersedes D-181.
    expect(
      textsAroundList(markup, "members-lens", "org-members-table"),
      "another pager or range line around the members is retired (D-181)",
    ).toEqual(["45件中21〜22件", "前へ", "1", "2", "3", "次へ"]);
  });

  it("preserves q and role in filtered links", () => {
    const markup = pagedMarkup(
      {
        q: "hanako",
        role: "member",
        members: { rows: MEMBER_ROWS, total: 45, memberCount: 60, adminCount: 1 },
      },
      "/org/members?q=hanako&role=member",
    );
    expect(markup).toMatch(/href="\/org\/members\?q=hanako&amp;role=member&amp;page=2"/);
    // The range line counts the narrowed list; the tab label the whole one.
    expect(markup).toContain("45件中1〜2件");
    expect(markup).toContain("60");
  });

  it("keeps tab=invites on equivalent invitation pagination links", () => {
    const markup = pagedMarkup(
      {
        tab: "invites",
        page: 2,
        invites: { rows: PAGED_INVITE_ROWS, total: 21, pendingCount: 21 },
      },
      "/org/members?tab=invites&page=2",
    );
    expect(markup).toContain("21件中21〜21件");
    // Goes in the pull request that supersedes D-181.
    expect(
      textsAroundList(markup, "members-lens", "org-invites-table"),
      "another pager or range line around the invitations is retired (D-181)",
    ).toEqual(["21件中21〜21件", "前へ", "1", "2", "次へ"]);
    const [range, table, nav] = bundleOrder(markup, "org-invites-table");
    expect(range).toBeGreaterThan(-1);
    expect(range).toBeLessThan(table as number);
    expect(table).toBeLessThan(nav as number);
    expect(markup).toMatch(/<a[^>]*href="\/org\/members\?tab=invites"[^>]*>1<\/a>/);
    expect(markup).toMatch(/<a[^>]*aria-current="page"[^>]*>2<\/a>/);
  });

  it("shows only the range on a single page", () => {
    const markup = pagedMarkup({});
    expect(markup).toContain("2件中1〜2件");
    expect(markup).not.toContain('aria-label="ページ送り"');
  });

  it("shows only the empty state without range or navigation for zero results", () => {
    const markup = pagedMarkup({
      members: { rows: [], total: 0, memberCount: 0, adminCount: 0 },
    });
    expect(markup).toContain('data-testid="org-members-empty"');
    expect(markup).not.toContain('data-testid="pagination-range"');
    expect(markup).not.toContain('aria-label="ページ送り"');
  });

  it("groups range, table and navigation as direct children outside space-y (AC6)", async () => {
    await mount();
    const range = byTestId("pagination-range");
    const bundle = range.parentElement as HTMLElement;
    expect(bundle.contains(byTestId("org-members-table"))).toBe(true);
    expect(bundle.parentElement?.className ?? "").not.toMatch(/space-(x|y)-/);
    expect(bundle.className).not.toMatch(/space-(x|y)-/);
  });
});

it("avoids overflow ancestors on the member table and portals the menu (AC-web11)", async () => {
  await mount();
  const table = byTestId("org-members-table");
  let node: HTMLElement | null = table.parentElement;
  const overflowPattern = /overflow-(x-)?(auto|hidden|scroll)/;
  while (node !== null) {
    expect(node.className).not.toMatch(overflowPattern);
    node = node.parentElement;
  }
  // The kebab menu portals to body: its content node is OUTSIDE the table's
  // React container, so no ancestor overflow context can ever clip it.
  await openMenu(`org-member-menu-${MEMBER_ID}`);
  const item = byTestId(`org-member-remove-${MEMBER_ID}`);
  expect(container.contains(item)).toBe(false);
});

it("shows only administrator, member and reviewer explanations and restores focus after outside click or Escape (AC-web9)", async () => {
  await mount();
  const toggle = byTestId("org-role-help-toggle");
  // Closed by default — the help never stands open; Radix keeps the closed
  // face out of the DOM, so open/closed reads from the trigger.
  expect(toggle.getAttribute("data-state")).toBe("closed");
  expect(queryTestId("org-role-help")).toBeNull();
  // jsdom's click does not focus the button. Reproduce the pointer sequence so focus can return
  // on close.
  await pressWithPointer(toggle);
  expect(toggle.getAttribute("data-state")).toBe("open");
  const content = byTestId("org-role-help");
  // Portal: the face lives outside the table's React container, so no
  // ancestor overflow context clips it and it never widens the table.
  expect(container.contains(content)).toBe(false);
  // Three lines in the role select's order, with separate role and help elements, and no
  // per-job supplement (that sentence belongs to each job's own page).
  const lines = Array.from(content.querySelectorAll("p")).map((p) =>
    Array.from(p.children, (child) => child.textContent),
  );
  expect(lines).toEqual([
    [jaOrg.role.admin, jaOrg.members.roleHelpAdmin],
    [jaOrg.role.member, jaOrg.members.roleHelpMember],
    [jaOrg.role.evaluator, jaOrg.members.roleHelpEvaluator],
  ]);
  expect(content.textContent).not.toContain("求人ごとの見え方と決裁は");
  // An outside press closes the face and returns focus to the trigger.
  const outside = byTestId("org-members-table");
  await act(async () => {
    outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    outside.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(queryTestId("org-role-help")).toBeNull();
  expect(toggle.getAttribute("data-state")).toBe("closed");
  // The focus return runs in FocusScope's unmount setTimeout(0) — a fixed
  // wait races it on a fast machine, so poll for it.
  await vi.waitFor(() => expect(document.activeElement).toBe(toggle));
  // Reopen; Escape closes the same way.
  await click("org-role-help-toggle");
  await flush();
  expect(toggle.getAttribute("data-state")).toBe("open");
  expect(queryTestId("org-role-help")).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(queryTestId("org-role-help")).toBeNull();
  expect(toggle.getAttribute("data-state")).toBe("closed");
  await vi.waitFor(() => expect(document.activeElement).toBe(toggle));
});

/**
 * A real pointer's press on a button, each event its own render: a mouse
 * press is pointerdown, the focus it gives, then click; a touch tap (Android
 * Chrome) is pointerdown, pointerup, pointerout and pointerleave, THEN the
 * focus, then click — the mark must survive the leave to cover that focus.
 */
async function pressWithPointer(
  target: HTMLElement,
  pointer: "mouse" | "touch" = "mouse",
): Promise<void> {
  const sequence =
    pointer === "touch"
      ? ["pointerdown", "pointerup", "pointerout", "pointerleave"]
      : ["pointerdown"];
  for (const type of sequence) {
    await act(async () => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: type !== "pointerleave" }));
    });
  }
  await act(async () => {
    target.focus();
  });
  await act(async () => {
    target.click();
  });
  await flush();
}

it("opens role help on keyboard focus without double toggling on click or reopening after Escape", async () => {
  await mount();
  const toggle = byTestId("org-role-help-toggle");
  // The box is a flex box so the coarse min-size applies (D-064); the fine
  // box stays the glyph's own.
  expect(toggle.classList.contains("coarse-hit-target")).toBe(true);
  expect(toggle.classList.contains("inline-flex")).toBe(true);
  expect(toggle.classList.contains("p-0")).toBe(true);

  // Keyboard: focus alone (no pointerdown) opens the face.
  await act(async () => {
    toggle.focus();
  });
  await flush();
  expect(toggle.getAttribute("data-state")).toBe("open");
  expect(queryTestId("org-role-help")).not.toBeNull();
  // Focus stays on "(?)": the face is prose, nothing in it to tab to.
  expect(document.activeElement).toBe(toggle);

  // Moving on (Tab) closes the face and focus is where the person put it.
  const next = byTestId("org-invite-open");
  await act(async () => {
    next.focus();
  });
  await flush();
  expect(toggle.getAttribute("data-state")).toBe("closed");
  expect(queryTestId("org-role-help")).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(next));

  // Back onto "(?)" by keyboard: opens again.
  await act(async () => {
    toggle.focus();
  });
  await flush();
  expect(toggle.getAttribute("data-state")).toBe("open");

  // Escape closes it with focus on "(?)" — and that does not open it again.
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(toggle));
  await flush();
  expect(toggle.getAttribute("data-state")).toBe("closed");
  expect(queryTestId("org-role-help")).toBeNull();

  // Pointer: one press (pointerdown → focus → click) opens once; the next closes.
  await act(async () => {
    toggle.blur();
  });
  await pressWithPointer(toggle);
  expect(toggle.getAttribute("data-state")).toBe("open");
  expect(queryTestId("org-role-help")).not.toBeNull();
  await pressWithPointer(toggle);
  expect(toggle.getAttribute("data-state")).toBe("closed");
  expect(queryTestId("org-role-help")).toBeNull();

  // Touch (Android Chrome): pointerleave comes before the focus; one tap
  // opens once and the face stays.
  await act(async () => {
    toggle.blur();
  });
  await pressWithPointer(toggle, "touch");
  expect(toggle.getAttribute("data-state")).toBe("open");
  expect(queryTestId("org-role-help")).not.toBeNull();
  await pressWithPointer(toggle, "touch");
  expect(toggle.getAttribute("data-state")).toBe("closed");
});

// “Actions for {name}” must include the visible word “Actions” even with a decorative glyph.
it("shows Actions on both row menus with person-specific accessible names and coarse-hit-height", async () => {
  await mount();
  const member = byTestId(`org-member-menu-${MEMBER_ID}`);
  expect(member.classList.contains("coarse-hit-height")).toBe(true);
  expect(member.classList.contains("size-7")).toBe(false);
  expect(member.textContent).toBe(`⋯${jaOrg.members.rowActions}`);
  expect(member.querySelector('[aria-hidden="true"]')?.textContent).toBe("⋯");
  expect(member.getAttribute("aria-label")).toBe("Invited Userの操作");
  expect(member.getAttribute("aria-label")).toContain(jaOrg.members.rowActions);
  await act(async () => {
    root.unmount();
  });
  container.remove();
  await mount(invitesTabData());
  const invite = byTestId(`org-invite-menu-${INVITE_ID}`);
  expect(invite.classList.contains("coarse-hit-height")).toBe(true);
  expect(invite.textContent).toBe(`⋯${jaOrg.members.rowActions}`);
  expect(invite.getAttribute("aria-label")).toMatch(/^.+の操作$/);
});

it("wraps both tab results and pagers in a single idle members-lens outside the toolbar without disabling navigation (D-242)", async () => {
  await mount(
    loaderData({
      members: { rows: MEMBER_ROWS, total: 21, memberCount: 21, adminCount: 1 },
    }),
  );
  const lens = byTestId("members-lens");
  expect(document.querySelectorAll("[data-testid='members-lens']")).toHaveLength(1);
  expect(lens.getAttribute("aria-busy")).toBe("false");
  // The box is not positioned: a `relative` here composited the armed role
  // confirm's scene and re-rasterised the table (the VRT baseline moved).
  expect(lens.classList.contains("relative")).toBe(false);
  expect(lens.querySelector("[data-testid='pagination-range']")).not.toBeNull();
  expect(lens.querySelector("[data-testid='org-members-table']")).not.toBeNull();
  expect(lens.querySelector("nav")).not.toBeNull();
  // The tool row and the tab rail stand above the lens, outside it.
  expect(lens.querySelector("[data-testid='org-members-search']")).toBeNull();
  expect(lens.querySelector("[data-testid='org-members-role-filter']")).toBeNull();
  expect(lens.querySelector("[data-testid='org-members-tab-members']")).toBeNull();
  for (const testId of ["org-members-tab-members", "org-members-tab-invites"]) {
    const tab = byTestId(testId);
    expect(tab.hasAttribute("aria-busy")).toBe(false);
    expect(tab.hasAttribute("disabled")).toBe(false);
  }
  for (const anchor of lens.querySelectorAll("nav a")) {
    expect(anchor.hasAttribute("aria-busy")).toBe(false);
    expect(anchor.hasAttribute("disabled")).toBe(false);
  }
  expect(lens.querySelectorAll("nav a").length).toBeGreaterThan(0);
  expect(document.querySelector("[data-testid='tab-pending']")).toBeNull();

  act(() => {
    root.unmount();
  });
  container.remove();

  // The invites tab: the same one lens wraps the invites table, and the
  // empty face when nothing is pending.
  await mount(
    loaderData({
      tab: "invites",
      invites: {
        rows: [
          {
            invitationId: "33333333-3333-4333-8333-333333333333",
            email: "pending@example.com",
            role: "member",
            invitedAt: "2026-08-01T00:00:00.000Z",
            copyable: false,
            expiresAt: "2026-08-08T00:00:00.000Z",
            expired: false,
          },
        ],
        total: 21,
        pendingCount: 21,
      },
    }),
  );
  const invitesLens = byTestId("members-lens");
  expect(invitesLens.getAttribute("aria-busy")).toBe("false");
  expect(invitesLens.querySelector("[data-testid='org-invites-table']")).not.toBeNull();
  expect(invitesLens.querySelector("nav")).not.toBeNull();
  expect(invitesLens.querySelector("[data-testid='org-members-search']")).toBeNull();
  expect(document.querySelector("[data-testid='tab-pending']")).toBeNull();

  act(() => {
    root.unmount();
  });
  container.remove();

  await mount(loaderData({ tab: "invites" }));
  expect(
    byTestId("members-lens").querySelector("[data-testid='org-invites-empty']"),
  ).not.toBeNull();
  expect(byTestId("members-lens").getAttribute("aria-busy")).toBe("false");
});

it("keeps the invitation dialog and inputs on network failure and closes after retrying the same recipients", async () => {
  await mount();
  await openInviteModal("new@example.com");
  responses.push(new TypeError("Failed to fetch"));
  await click("org-invite-submit");
  await flush();

  expect(received).toHaveLength(1);
  expect(document.body.textContent).not.toContain(jaCommon.error.backHome);
  expect(document.body.textContent).not.toContain(jaCommon.error.loadFailed);
  const banner = byTestId("org-invite-modal").querySelector<HTMLElement>(
    "[data-testid='send-failed']",
  );
  expect(banner?.getAttribute("role")).toBe("alert");
  expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
  expect(
    document.querySelector<HTMLTextAreaElement>("[data-testid='org-invite-emails']")?.value,
  ).toBe("new@example.com");

  // While the resend is out only the Banner's hand spins (D-360): the send
  // button pressed before the cut is disabled with the rest, not busy.
  const pending = deferred();
  responses.push(pending.promise);
  await click("send-failed-retry");
  expect(
    Array.from(document.querySelectorAll("[aria-busy='true']"), (el) =>
      el.getAttribute("data-testid"),
    ),
  ).toEqual(["send-failed-retry"]);
  const submit = byTestId("org-invite-submit") as HTMLButtonElement;
  expect(unpressable(submit)).toBe(true);
  expect(submit.hasAttribute("aria-busy")).toBe(false);

  pending.resolve({ ok: true, bulk: { created: 1, mailed: 1, failures: [] } });
  await flush();

  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(received[0]);
  expect(queryTestId("org-invite-modal")).toBeNull();
  expect(queryTestId("send-failed")).toBeNull();
  expect(queryTestId("org-members-send-failed")).toBeNull();
  expect(toasts("1件の招待を送信しました。")).toHaveLength(1);
});

it("retains and retries the new role after network failure", async () => {
  // A modal the test before closed is still in its closing interval on the
  // module's clock, and a band entering in it waits for the page to settle
  // (D-442). Nobody changes a role that fast after a close.
  await closeSettled();
  await mount();
  responses.push(new TypeError("Failed to fetch"));
  await changeSelect(`org-member-role-select-${MEMBER_ID}`, "evaluator");
  await click(`org-member-role-confirm-${MEMBER_ID}`);
  await flush();

  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ intent: "changeRole", role: "evaluator" });
  expect(selectValue(`org-member-role-select-${MEMBER_ID}`)).toBe("evaluator");
  expect(byTestId("org-members-send-failed").getAttribute("role")).toBe("alert");
  expect(toasts("変更しました")).toHaveLength(0);

  // While the resend is out the retry is the rail's pressed hand (D-360):
  // disabled and busy. A second press sends nothing more — the rail's own
  // in-flight net would drop it too, so the disabled face is what this reads.
  const pending = deferred();
  responses.push(pending.promise);
  await click("org-members-send-failed-retry");
  const retry = byTestId("org-members-send-failed-retry") as HTMLButtonElement;
  expect(unpressable(retry)).toBe(true);
  expect(retry.getAttribute("aria-busy")).toBe("true");
  await click("org-members-send-failed-retry");
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(received[0]);

  pending.resolve({ ok: true, intent: "changeRole" });
  await flush();
  expect(received).toHaveLength(2);
  expect(queryTestId("org-members-send-failed")).toBeNull();
});
