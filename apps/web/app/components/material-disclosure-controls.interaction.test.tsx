// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useFetcher, useLoaderData } from "react-router";
import { afterEach, expect, it } from "vitest";
import type { ImportTraySourceView } from "../import-tray.server";
import { jaTestInstance } from "../i18n/test-instance";
import { MaterialDisclosureControls } from "./material-disclosure-controls";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;

function sourceView(
  policy: ImportTraySourceView["disclosure"]["policy"],
  canShare = true,
  id = "11111111-1111-4111-8111-111111111111",
): ImportTraySourceView {
  return {
    id,
    kind: "url",
    label: "https://example.com",
    status: "drafted",
    stage: null,
    error: null,
    draftCount: 0,
    resolvedCount: 0,
    sectionCounts: [],
    createdAt: "2026-08-01T09:00:00.000Z",
    thumbnailUrl: null,
    url: "https://example.com",
    hasFile: false,
    canShare,
    disclosure: {
      policy,
      shares: [
        { organizationId: "org-1", organizationName: "Company A", state: "granted" },
        { organizationId: "org-2", organizationName: "Company B", state: "withdrawn" },
      ],
    },
  };
}

function Host({
  policy,
  canShare,
}: {
  policy: ImportTraySourceView["disclosure"]["policy"];
  canShare: boolean;
}) {
  const fetcher = useFetcher<{ error?: string }>();
  return (
    <MaterialDisclosureControls
      source={sourceView(policy, canShare)}
      action="/profile"
      fetcher={fetcher}
    />
  );
}

async function mount(
  policy: ImportTraySourceView["disclosure"]["policy"],
  canShare = true,
): Promise<void> {
  received = [];
  router = createMemoryRouter(
    [
      {
        path: "/profile",
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return { ok: true };
        },
        HydrateFallback: () => null,
        Component: () => <Host policy={policy} canShare={canShare} />,
      },
    ],
    { initialEntries: ["/profile"] },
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
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

function byTestId(id: string): HTMLElement {
  const node = container.querySelector(`[data-testid="${id}"]`);
  if (!(node instanceof HTMLElement)) throw new Error(`missing ${id}`);
  return node;
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

const SOURCE = "11111111-1111-4111-8111-111111111111";

async function openControls(): Promise<void> {
  await click(byTestId(`material-disclosure-toggle-${SOURCE}`));
}

async function selectPolicy(value: string): Promise<void> {
  const select = byTestId(`material-policy-select-${SOURCE}`);
  const el = select.querySelector("select") ?? select;
  await act(async () => {
    (el as HTMLSelectElement).value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const WIDEN_WARNINGS = [
  "Individual sharing settings do not apply",
  "ダウンロードされたファイルは取り戻せません",
] as const;
const NARROW_NOTES = ["企業が取得済みの資料と依頼への回答記録は残ります"] as const;

it("a widening policy move applies on the one press — no consent warning", async () => {
  await mount("private");
  await openControls();
  await selectPolicy("on_match");
  expect(received).toEqual([]);
  await click(byTestId(`material-policy-apply-${SOURCE}`));
  await act(async () => {});
  expect(received).toEqual([
    { _action: "set-material-policy", sourceId: SOURCE, policy: "on_match" },
  ]);
  for (const warning of [...WIDEN_WARNINGS, ...NARROW_NOTES]) {
    expect(container.textContent).not.toContain(warning);
  }
});

it("a narrowing policy move applies on the one press with no downloads-stay-out note", async () => {
  await mount("on_match");
  await openControls();
  await selectPolicy("private");
  await click(byTestId(`material-policy-apply-${SOURCE}`));
  await act(async () => {});
  expect(received).toEqual([
    { _action: "set-material-policy", sourceId: SOURCE, policy: "private" },
  ]);
  for (const note of [...WIDEN_WARNINGS, ...NARROW_NOTES]) {
    expect(container.textContent).not.toContain(note);
  }
});

it("disables Change and skips writes for an unchanged selection", async () => {
  await mount("on_match");
  await openControls();
  const apply = byTestId(`material-policy-apply-${SOURCE}`);
  expect(apply.hasAttribute("disabled")).toBe(true);
  await click(apply);
  await act(async () => {});
  expect(received).toEqual([]);
  // Picking a different stage arms the button; picking the current one again disarms it.
  await selectPolicy("private");
  expect(byTestId(`material-policy-apply-${SOURCE}`).hasAttribute("disabled")).toBe(false);
  await selectPolicy("on_match");
  expect(byTestId(`material-policy-apply-${SOURCE}`).hasAttribute("disabled")).toBe(true);
  expect(received).toEqual([]);
});

it("offers no explicit-share entry point: no combobox", async () => {
  await mount("private");
  await openControls();
  // The all-organization grantee directory is gone from the panel.
  expect(container.querySelector('[role="combobox"]')).toBeNull();
  // A withdrawn standing stays listed (org-2).
  expect(container.textContent).toContain("Company B");
});

it("withdrawing a share confirms with the note and posts the withdraw verb", async () => {
  await mount("private");
  await openControls();
  const withdraw = byTestId(`material-share-withdraw-${SOURCE}-org-1`);
  // The quiet text button keeps its face and wears the box itself (D-276).
  for (const name of ["coarse-hit-target", "text-fg-muted", "text-meta", "hover:underline"]) {
    expect(withdraw.classList.contains(name), name).toBe(true);
  }
  await click(byTestId(`material-share-withdraw-${SOURCE}-org-1`));
  expect(container.textContent).toContain("企業が取得済みの資料と依頼への回答記録は残ります");
  expect(received).toEqual([]);
  await click(byTestId(`material-share-withdraw-confirm-${SOURCE}-org-1`));
  await act(async () => {});
  expect(received).toEqual([
    { _action: "withdraw-material-share", sourceId: SOURCE, granteeOrganizationId: "org-1" },
  ]);
});

it("a row with nothing to hand over offers no policy choice, and its standing share still withdraws", async () => {
  await mount("private", false);
  await openControls();
  expect(container.querySelector(`[data-testid="material-policy-select-${SOURCE}"]`)).toBeNull();
  expect(container.querySelector(`[data-testid="material-policy-apply-${SOURCE}"]`)).toBeNull();
  expect(container.textContent).not.toContain("自動共有の設定");
  expect(byTestId(`material-share-${SOURCE}-org-1`).textContent).toContain("許可済み");
  expect(byTestId(`material-share-${SOURCE}-org-2`).textContent).toContain("停止中");
  await click(byTestId(`material-share-withdraw-${SOURCE}-org-1`));
  await click(byTestId(`material-share-withdraw-confirm-${SOURCE}-org-1`));
  await act(async () => {});
  expect(received).toEqual([
    { _action: "withdraw-material-share", sourceId: SOURCE, granteeOrganizationId: "org-1" },
  ]);
});

it("an open withdraw question takes the chip and itself to a wrapping line of their own, and only while open (D-316)", async () => {
  await mount("private");
  await openControls();
  // The share row's second child is the chip-plus-question line.
  const line = (organizationId: string): Element => {
    const node = byTestId(`material-share-${SOURCE}-${organizationId}`).children[1];
    if (node === undefined) throw new Error(`missing line for ${organizationId}`);
    return node;
  };
  const ownLine = (organizationId: string): boolean[] =>
    ["basis-full", "flex-wrap"].map((name) => line(organizationId).classList.contains(name));
  expect(ownLine("org-1")).toEqual([false, false]);
  expect(ownLine("org-2")).toEqual([false, false]);
  await click(byTestId(`material-share-withdraw-${SOURCE}-org-1`));
  expect(ownLine("org-1")).toEqual([true, true]);
  // A row whose question is not open keeps today's line.
  expect(ownLine("org-2")).toEqual([false, false]);
  await click(byTestId(`material-share-withdraw-confirm-${SOURCE}-org-1`));
  await act(async () => {});
  expect(ownLine("org-1")).toEqual([false, false]);
});

/**
 * The pressed “Change” and the focus of the person who pressed it (D-408):
 * two materials on the shelf's one rail, a loader that says the first one's
 * policy, and an action the test answers.
 */
type Policy = ImportTraySourceView["disclosure"]["policy"];
const NEIGHBOUR = "22222222-2222-4222-8222-222222222222";
let policyOnTheServer: Policy;
let answer: (how: "through" | "refused" | "cut") => void;

function Shelf() {
  const { policy } = useLoaderData<{ policy: Policy }>();
  const fetcher = useFetcher<{ error?: string }>();
  return (
    <>
      <MaterialDisclosureControls source={sourceView(policy)} action="/profile" fetcher={fetcher} />
      <MaterialDisclosureControls
        source={sourceView("private", true, NEIGHBOUR)}
        action="/profile"
        fetcher={fetcher}
      />
    </>
  );
}

async function mountShelf(): Promise<void> {
  received = [];
  policyOnTheServer = "private";
  router = createMemoryRouter(
    [
      {
        path: "/profile",
        loader: () => ({ policy: policyOnTheServer }),
        action: async ({ request }) => {
          const sent = Object.fromEntries((await request.formData()).entries());
          received.push(sent);
          const how = await new Promise<"through" | "refused" | "cut">((resolve) => {
            answer = resolve;
          });
          if (how === "refused")
            return data({ error: "The material could not be found." }, { status: 400 });
          if (how === "cut") return data({ transportFailed: true }, { status: 503 });
          policyOnTheServer = sent.policy as Policy;
          return { ok: true };
        },
        HydrateFallback: () => null,
        Component: Shelf,
      },
    ],
    { initialEntries: ["/profile"] },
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
  await openControls();
  await click(byTestId(`material-disclosure-toggle-${NEIGHBOUR}`));
}

const apply = (): HTMLElement => byTestId(`material-policy-apply-${SOURCE}`);
/** `disabled`, `aria-disabled`, `aria-busy`, as the hand wears them. */
const face = (hand: HTMLElement): (string | null)[] => [
  hand.getAttribute("disabled"),
  hand.getAttribute("aria-disabled"),
  hand.getAttribute("aria-busy"),
];
const OPEN = [null, null, null];
const OFF = ["", null, null];
const KEPT = [null, "true", null];
const SPINNING = [null, "true", "true"];

async function pressWithTheFocus(policy: Policy): Promise<void> {
  await selectPolicy(policy);
  await act(async () => {
    apply().focus();
    apply().click();
  });
}

async function answerWith(how: "through" | "refused" | "cut"): Promise<void> {
  await act(async () => answer(how));
  await act(async () => {});
}

it("spins and retains focus only on the active Change button while disabling its neighbor", async () => {
  await mountShelf();
  await pressWithTheFocus("on_match");
  expect(face(apply())).toEqual(SPINNING);
  expect(document.activeElement).toBe(apply());
  expect(face(byTestId(`material-policy-apply-${NEIGHBOUR}`))).toEqual(OFF);
  await answerWith("through");
});

it("once through, the pressed hand stays dim with the focus, spends further presses, and turns off as the focus leaves", async () => {
  await mountShelf();
  await pressWithTheFocus("on_match");
  await answerWith("through");
  expect(byTestId(`material-disclosure-${SOURCE}`).textContent).toBe("両想いで自動共有");
  expect(face(apply())).toEqual(KEPT);
  expect(document.activeElement).toBe(apply());
  await click(apply());
  expect(received).toHaveLength(1);
  await act(async () => byTestId(`material-policy-select-${SOURCE}`).focus());
  expect(face(apply())).toEqual(OFF);
});

it("a refused send never took the focus's hand away, and leaves it available with the focus on it", async () => {
  await mountShelf();
  await pressWithTheFocus("on_match");
  expect(face(apply())).toEqual(SPINNING);
  await answerWith("refused");
  expect(byTestId("material-disclosure-error").textContent).toBe(
    "The material could not be found.",
  );
  expect(face(apply())).toEqual(OPEN);
  expect(document.activeElement).toBe(apply());
});

it("after a send cut off, a hand turned off some other way is not kept — and never spins for the neighbour's send", async () => {
  await mountShelf();
  await pressWithTheFocus("on_match");
  await answerWith("cut");
  expect(face(apply())).toEqual(OPEN);
  // The selection goes back to the current policy.
  await selectPolicy("private");
  expect(face(apply())).toEqual(OFF);
  // The policy that press asked for arrives another way.
  await selectPolicy("on_match");
  policyOnTheServer = "on_match";
  await act(async () => router.revalidate());
  expect(face(apply())).toEqual(OFF);
  // The neighbour's own send.
  await selectPolicy("private");
  await act(async () => {
    (byTestId(`material-policy-select-${NEIGHBOUR}`) as HTMLSelectElement).value = "on_match";
    byTestId(`material-policy-select-${NEIGHBOUR}`).dispatchEvent(
      new Event("change", { bubbles: true }),
    );
  });
  await click(byTestId(`material-policy-apply-${NEIGHBOUR}`));
  expect(face(apply())).toEqual(OFF);
  await answerWith("through");
});

/**
 * A withdrawn share stays in its row, and its state says the answer where the
 * pressed hand stood (D-436): a loader that says the share's state, and an
 * action that withdraws it.
 */
let withdrawnOnTheServer: boolean;

function SharesShelf() {
  const { withdrawn } = useLoaderData<{ withdrawn: boolean }>();
  const fetcher = useFetcher<{ error?: string }>();
  const source = sourceView("private");
  const shares = source.disclosure.shares.map((share) =>
    share.organizationId === "org-1" && withdrawn
      ? { ...share, state: "withdrawn" as const }
      : share,
  );
  return (
    <MaterialDisclosureControls
      source={{ ...source, disclosure: { ...source.disclosure, shares } }}
      action="/profile"
      fetcher={fetcher}
    />
  );
}

it("the withdrawn share's state takes the focus its confirming press held (D-436)", async () => {
  withdrawnOnTheServer = false;
  router = createMemoryRouter(
    [
      {
        path: "/profile",
        loader: () => ({ withdrawn: withdrawnOnTheServer }),
        action: () => {
          withdrawnOnTheServer = true;
          return { ok: true };
        },
        HydrateFallback: () => null,
        Component: SharesShelf,
      },
    ],
    { initialEntries: ["/profile"] },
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
  await openControls();
  await click(byTestId(`material-share-withdraw-${SOURCE}-org-1`));
  const confirm = byTestId(`material-share-withdraw-confirm-${SOURCE}-org-1`);
  await act(async () => {
    confirm.focus();
    confirm.click();
  });
  await act(async () => {});
  const state = byTestId(`material-share-state-${SOURCE}-org-1`);
  expect(state.textContent).toBe("停止中");
  expect(document.activeElement).toBe(state);
  // No control: out of the Tab order, and no ring.
  expect(state.tabIndex).toBe(-1);
  expect(state.classList.contains("outline-none")).toBe(true);
});
