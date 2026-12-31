// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  RouterProvider,
  useActionData,
  useLoaderData,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/pools";
import PoolsPage from "./pools";
import { toastWords } from "../testing/toast-words";
import { settleOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";
import { settleReturnedFocus } from "../components/ui/overlay-open-focus.test-helper";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type PoolRow = {
  id: string;
  kind: string;
  name: string;
  aggregates: { members: number; unevaluated: number; evaluated: number };
};

const seedRow = (id: string, name: string, members = 0): PoolRow => ({
  id,
  kind: "pool",
  name,
  aggregates: { members, unevaluated: members, evaluated: 0 },
});

/** Mutable server-side pool state — revalidation reads the mutated list. */
let serverPools: PoolRow[] = [];
/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
/** A gate the next action waits on before answering — holds the fetcher in flight. */
let hold: Promise<void> | null = null;

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  const props = { loaderData, actionData, params: {} };
  return (
    <>
      <PoolsPage {...(props as unknown as Route.ComponentProps)} />
      <Toaster />
    </>
  );
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/pools",
        Component: PageHarness,
        loader: () => ({ metaTitle: "x", pools: [...serverPools], poolJobs: [] }),
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          actionBodies.push(body);
          if (hold !== null) {
            const gate = hold;
            hold = null;
            await gate;
          }
          if (body._action === "create-pool") {
            if (body.name === "Duplicate pool") {
              return data({ error: "This pool name is taken." }, { status: 400 });
            }
            // The action's own empty refusal names the field (D-227) — the
            // client never sends an empty name, so a marker name stands in.
            if (body.name === "Rejected pool") {
              return data({ error: "Enter a pool name.", field: "name" }, { status: 400 });
            }
            serverPools.push(seedRow(`created-${actionBodies.length}`, body.name ?? ""));
          }
          if (body._action === "delete-pool") {
            serverPools = serverPools.filter((pool) => pool.id !== body.poolId);
          }
          return { ok: true };
        },
      },
    ],
    { initialEntries: ["/pools"] },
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
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  await act(async () => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
  serverPools = [];
  actionBodies = [];
  hold = null;
});

/** Let the router process a released answer and its revalidation before asserting. */
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const nameInput = (): HTMLInputElement | null =>
  document.querySelector<HTMLInputElement>("[data-testid='pool-create-name']");

const click = async (testId: string): Promise<void> => {
  await act(async () => {
    byTestId(testId)?.click();
  });
};

const confirmArmed = () => document.querySelectorAll("[data-confirm-armed='true']");
const cancelButton = (): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>("[data-confirm-cancel='true']");
const toasts = (): string[] =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-testid='toast']")).map((node) =>
    toastWords(node),
  );

describe("pool creation and deletion via fetcher", () => {
  it("creates with _panel without navigating, shows the row after revalidation and resets the form", async () => {
    await mount();
    const before = router.state.location;
    const input = nameInput();
    if (input === null) throw new Error("create input missing");
    input.value = "New pool";

    await act(async () => {
      byTestId("pool-create-submit")?.click();
    });

    // No navigation: same location object semantics (path, search, key).
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.search).toBe(before.search);
    expect(router.state.location.key).toBe(before.key);
    // The action got ONE fetcher post carrying the marker and the name.
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?._action).toBe("create-pool");
    expect(actionBodies[0]?._panel).toBe("1");
    expect(actionBodies[0]?.name).toBe("New pool");
    // Revalidation delivered the new row in place.
    expect(byTestId("pool-created-1")?.textContent).toContain("New pool");
    // Success blanks the create form (the redirect remount's equivalent).
    expect(nameInput()?.value).toBe("");
    expect(byTestId("pool-error")).toBeNull();
  });

  it("confirms before deleting with _panel, removes the row after revalidation without navigating and names the pool in the toast", async () => {
    serverPools = [seedRow("doomed", "Pool to delete")];
    await mount();
    const before = router.state.location;
    expect(byTestId("pool-doomed")).not.toBeNull();
    // Idle: no question, no confirm button in the DOM.
    expect(byTestId("pool-delete-question-doomed")).toBeNull();
    expect(byTestId("pool-delete-confirm-doomed")).toBeNull();

    await click("pool-delete-doomed");
    // Armed: nothing sent, the row stays, the question names the pool, and
    // focus sits on cancel — never on the destructive control.
    expect(actionBodies).toHaveLength(0);
    expect(byTestId("pool-doomed")).not.toBeNull();
    expect(byTestId("pool-delete-question-doomed")?.textContent).toBe(
      "『Pool to delete』を削除します。元に戻せません。",
    );
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancelButton());

    await click("pool-delete-confirm-doomed");
    expect(router.state.location.key).toBe(before.key);
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?._action).toBe("delete-pool");
    expect(actionBodies[0]?.poolId).toBe("doomed");
    expect(actionBodies[0]?._panel).toBe("1");
    expect(byTestId("pool-doomed")).toBeNull();
    expect(byTestId("pool-error")).toBeNull();
    expect(toasts()).toEqual(["「Pool to delete」を削除しました"]);
    expect(confirmArmed()).toHaveLength(0);
  });

  it("shows the member count in a single confirmation and returns focus to the trigger on Escape (D-198)", async () => {
    serverPools = [seedRow("alpha", "Alpha Pool", 3), seedRow("beta", "Beta Pool")];
    await mount();

    await click("pool-delete-alpha");
    expect(byTestId("pool-delete-question-alpha")?.textContent).toBe(
      "『Alpha Pool』を削除します。所属する3人はこのプールから外れますが、評価の記録は残ります。元に戻せません。",
    );
    expect(confirmArmed()).toHaveLength(1);

    // Arming the other row closes the first question — one armed at a time.
    await click("pool-delete-beta");
    expect(byTestId("pool-delete-question-alpha")).toBeNull();
    expect(byTestId("pool-delete-question-beta")).not.toBeNull();
    expect(confirmArmed()).toHaveLength(1);
    expect(actionBodies).toHaveLength(0);

    // Escape inside the armed face disarms and returns focus to the trigger.
    await act(async () => {
      cancelButton()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(confirmArmed()).toHaveLength(0);
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("pool-delete-beta"));
    expect(actionBodies).toHaveLength(0);
    expect(byTestId("pool-alpha")).not.toBeNull();
    expect(byTestId("pool-beta")).not.toBeNull();
  });

  it("disables create and both fields while creating, resets with one {name} toast on success and keeps create idle during deletion", async () => {
    serverPools = [seedRow("doomed", "Pool to delete")];
    await mount();
    const input = nameInput();
    if (input === null) throw new Error("create input missing");
    input.value = "New pool";
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await click("pool-create-submit");
    const submit = byTestId("pool-create-submit") as HTMLButtonElement;
    const job = byTestId("pool-create-job") as HTMLSelectElement;
    expect(actionBodies).toHaveLength(1);
    expect(submit.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(submit)).toBe(true);
    expect(unpressable(nameInput())).toBe(true);
    expect(unpressable(job)).toBe(true);

    await act(async () => {
      release();
    });
    await settle();
    expect(submit.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(submit)).toBe(false);
    expect(unpressable(nameInput())).toBe(false);
    expect(unpressable(job)).toBe(false);
    expect(nameInput()?.value).toBe("");
    expect(byTestId("pool-created-1")?.textContent).toContain("New pool");
    expect(toasts().filter((text) => text.endsWith("を作成しました"))).toEqual([
      "「New pool」を作成しました",
    ]);

    // A delete in flight on the shared fetcher is not the create's send.
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await click("pool-delete-doomed");
    await click("pool-delete-confirm-doomed");
    expect(actionBodies).toHaveLength(2);
    expect(submit.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(submit)).toBe(false);
    expect(unpressable(nameInput())).toBe(false);
    await act(async () => {
      release();
    });
    await settle();
    expect(byTestId("pool-doomed")).toBeNull();
    expect(toasts().filter((text) => text.endsWith("を作成しました"))).toHaveLength(1);
  });

  it("shows a 400 in the pool-error banner and retains the entered name", async () => {
    await mount();
    const before = router.state.location;
    const input = nameInput();
    if (input === null) throw new Error("create input missing");
    input.value = "Duplicate pool";

    await act(async () => {
      byTestId("pool-create-submit")?.click();
    });

    expect(router.state.location.key).toBe(before.key);
    expect(byTestId("pool-error")?.textContent).toContain("This pool name is taken.");
    // The refused name stays in place for correction — no reset, no remount.
    expect(nameInput()?.value).toBe("Duplicate pool");
  });

  it("clears stale rejection banners on the next success like a redirect resetting actionData", async () => {
    serverPools = [seedRow("doomed", "Pool to delete")];
    await mount();
    const input = nameInput();
    if (input === null) throw new Error("create input missing");
    input.value = "Duplicate pool";

    await act(async () => {
      byTestId("pool-create-submit")?.click();
    });
    expect(byTestId("pool-error")).not.toBeNull();

    // A later successful delete replaces the shared fetcher's stale refusal.
    await click("pool-delete-doomed");
    await click("pool-delete-confirm-doomed");
    expect(byTestId("pool-doomed")).toBeNull();
    expect(byTestId("pool-error")).toBeNull();
    // The superseding delete must not blank the still-refused create input.
    expect(nameInput()?.value).toBe("Duplicate pool");
  });
});

describe("inline validation for empty pool names", () => {
  const SENTENCE = "プール名を入力してください。";

  it.each([
    ["empty", ""],
    ["whitespace only", "   "],
  ])(
    "%s name: blocks fetcher, focuses the aria-invalid field with pool-create-name-error alert and required badge, bypasses native validation and clears on input",
    async (_label, value) => {
      await mount();
      const input = nameInput();
      if (input === null) throw new Error("create input missing");
      expect(input.required).toBe(false);
      expect(input.closest("form")?.noValidate).toBe(true);
      expect(input.closest("label")?.textContent).toContain("必須");
      input.value = value;

      await click("pool-create-submit");

      expect(actionBodies).toHaveLength(0);
      const error = byTestId("pool-create-name-error");
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.textContent).toBe(SENTENCE);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
      expect(input.validationMessage).toBe("");
      expect(byTestId("pool-error")).toBeNull();
      // Nothing armed: the button is not busy.
      expect(unpressable(byTestId("pool-create-submit") as HTMLButtonElement)).toBe(false);

      await setInputValue(input, "N");
      expect(byTestId("pool-create-name-error")).toBeNull();
    },
  );

  it("shows field-specific 400 errors inline and duplicate errors without a field in pool-error", async () => {
    await mount();
    const input = nameInput();
    if (input === null) throw new Error("create input missing");
    input.value = "Rejected pool";
    await click("pool-create-submit");
    await settle();

    expect(actionBodies).toHaveLength(1);
    expect(byTestId("pool-create-name-error")?.textContent).toBe("Enter a pool name.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(byTestId("pool-error")).toBeNull();
    expect(nameInput()?.value).toBe("Rejected pool");

    input.value = "Duplicate pool";
    await click("pool-create-submit");
    await settle();
    expect(byTestId("pool-error")?.textContent).toContain("This pool name is taken.");
    expect(byTestId("pool-create-name-error")).toBeNull();
  });
});
