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
import { byTestId } from "../components/kept-read.test-helper";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import CandidateDetailPage from "./candidate-detail";
import type { Route } from "./+types/candidate-detail";
import { toastWords } from "../testing/toast-words";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PERSON_ID = "33333333-3333-4333-8333-333333333333";

/** Mutable server-side star state — revalidation reads the flipped value. */
let starred = false;
/** The organization's pools the room offers to add to (none by default). */
let serverPools: { id: string; name: string }[] = [];
/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
/** A gate the next action waits on before answering — holds the fetcher in flight. */
let hold: Promise<void> | null = null;

function roomView(overrides: Record<string, unknown> = {}) {
  return {
    personId: PERSON_ID,
    name: "Taro Candidate",
    work: [],
    skills: [],
    intent: { mobility: "actively_looking" },
    preferences: { desiredOccupations: [], desiredSalaryRows: [] },
    poolContext: { watchlist: starred ? [PERSON_ID] : [], pools: [...serverPools] },
    evaluation: null,
    itemEvaluations: [],
    verification: { canVerify: false, claims: [], badges: {} },
    isStaff: false,
    isSelf: false,
    job: null,
    jobOptions: [],
    proposal: [],
    proposalTerms: null,
    requestForm: { members: [], jobs: [] },
    openRequest: null,
    declines: [],
    requested: false,
    materials: [],
    ...overrides,
  };
}

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  const props = { loaderData, actionData, params: { personId: PERSON_ID } };
  return (
    <>
      <CandidateDetailPage {...(props as unknown as Route.ComponentProps)} />
      <Toaster />
    </>
  );
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

async function mount(viewOverrides: Record<string, unknown> = {}): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/candidates/:personId",
        Component: PageHarness,
        loader: () => ({ metaTitle: "x", view: roomView(viewOverrides) }),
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
          if (body._action === "star") starred = true;
          if (body._action === "unstar") starred = false;
          // The real action echoes the completed hand (the toast's material).
          if (body._action === "star" || body._action === "unstar") {
            return { ok: true, hand: { verb: body._action } };
          }
          if (body._action === "add-to-pool") {
            return { ok: true, hand: { verb: "add-to-pool", poolId: body.poolId } };
          }
          // The action's own field-bound refusal (D-227): the client never
          // sends an empty Other detail, so a marker detail stands in.
          if (
            body._action === "file-material-request" &&
            body.detail === "Rejected field content"
          ) {
            return data({ error: "Enter the detail.", field: "detail" }, { status: 400 });
          }
          return { ok: true };
        },
      },
      // The job-context render warms sibling reads (job reference); a memory
      // router without their routes would 404 the whole page.
      { path: "*", loader: () => ({}), Component: () => null },
    ],
    { initialEntries: [`/candidates/${PERSON_ID}`] },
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
  starred = false;
  serverPools = [];
  actionBodies = [];
  hold = null;
});

const toasts = (): string[] =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-testid='toast']")).map((node) =>
    toastWords(node),
  );

/** Let the router process a released answer and its revalidation before asserting. */
const settleRouter = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const POOL_ID = "66666666-6666-4666-8666-666666666666";
/** Open the pool button's list (pointerdown is the menu's open gesture) and press one pool's name. */
const pressPool = async (poolId: string): Promise<void> => {
  const trigger = byTestId(`pool-add-${PERSON_ID}`) as HTMLButtonElement;
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  const item = byTestId(`pool-add-item-${poolId}`);
  if (item === null) throw new Error("the pool list did not open");
  await act(async () => {
    item.click();
  });
};
/** An identified room (the toast names the person) with one pool to add to. */
const mountRoomWithPool = async (): Promise<void> => {
  serverPools = [{ id: POOL_ID, name: "Prospect" }];
  await mount({ kind: "identified" });
};

describe("pending and completion states for star and pool actions", () => {
  it("disables both actions and marks star busy until one response reverses the label and shows one toast despite repeated clicks", async () => {
    await mountRoomWithPool();
    const toggle = byTestId(`watchlist-toggle-${PERSON_ID}`) as HTMLButtonElement;
    const poolAdd = byTestId(`pool-add-${PERSON_ID}`) as HTMLButtonElement;
    // Idle: no busy, no disabled — the face VRT pins is untouched.
    expect(toggle.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(toggle)).toBe(false);
    expect(unpressable(poolAdd)).toBe(false);
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await act(async () => {
      toggle.click();
    });
    expect(actionBodies).toHaveLength(1);
    expect(toggle.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(toggle)).toBe(true);
    expect(poolAdd.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(poolAdd)).toBe(true);
    // A disabled button swallows the click: nothing reaches the server.
    await act(async () => {
      toggle.click();
    });
    expect(actionBodies).toHaveLength(1);
    expect(toasts()).toEqual([]);

    await act(async () => {
      release();
    });
    await settleRouter();
    const after = byTestId(`watchlist-toggle-${PERSON_ID}`) as HTMLButtonElement;
    expect(after.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(after)).toBe(false);
    expect(after.textContent).toBe("手元から外す");
    expect(unpressable(byTestId(`pool-add-${PERSON_ID}`) as HTMLButtonElement)).toBe(false);
    expect(toasts()).toEqual(["Taro Candidateさんを手元に置きました"]);
    // Revalidation re-renders the host with the same answer: no second toast.
    await settleRouter();
    expect(toasts()).toEqual(["Taro Candidateさんを手元に置きました"]);
  });

  it("marks pool addition busy, disables starring and shows one success toast naming candidate and pool", async () => {
    await mountRoomWithPool();
    const toggle = byTestId(`watchlist-toggle-${PERSON_ID}`) as HTMLButtonElement;
    const poolAdd = byTestId(`pool-add-${PERSON_ID}`) as HTMLButtonElement;
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await pressPool(POOL_ID);
    // The list closes with the press: the names are gone from the page.
    expect(byTestId(`pool-add-item-${POOL_ID}`)).toBeNull();
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]).toMatchObject({ _action: "add-to-pool", poolId: POOL_ID, _panel: "1" });
    expect(poolAdd.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(poolAdd)).toBe(true);
    expect(toggle.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(toggle)).toBe(true);
    await act(async () => {
      release();
    });
    await settleRouter();
    expect(toasts()).toEqual(["Taro Candidateさんを「Prospect」に追加しました"]);
  });
});

describe("uses fetcher submissions for standalone room actions", () => {
  it("stars with the panel marker without navigation and updates the label on revalidation", async () => {
    await mount();
    const before = router.state.location;
    const toggle = byTestId(`watchlist-toggle-${PERSON_ID}`);
    expect(toggle?.textContent).toBe("手元に置く");
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    // The env's hidden marker rides the DOM form itself.
    expect(
      byTestId("hands-card")?.querySelector("input[name='_panel']")?.getAttribute("value"),
    ).toBe("1");

    await act(async () => {
      toggle?.click();
    });

    // No navigation: same location object semantics (path, search, key).
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.search).toBe(before.search);
    expect(router.state.location.key).toBe(before.key);
    // The action got ONE fetcher post carrying the marker.
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?._action).toBe("star");
    expect(actionBodies[0]?._panel).toBe("1");
    // Revalidation delivered the flipped state in place.
    const after = byTestId(`watchlist-toggle-${PERSON_ID}`);
    expect(after?.textContent).toBe("手元から外す");
    expect(after?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId("pool-action-error")).toBeNull();
  });
});

function expectClosedKindVocabulary() {
  const kindSelect = byTestId("material-request-kind") as HTMLSelectElement | null;
  expect(kindSelect).not.toBeNull();
  expect(Array.from(kindSelect?.options ?? []).map((option) => option.value)).toEqual([
    "work_history",
    "resume",
    "portfolio",
    "other",
    "identity",
    "email",
    "phone",
  ]);
  expect(kindSelect?.options[4]?.textContent).toBe("氏名");
  expect(kindSelect?.options[5]?.textContent).toBe("メールアドレス");
  expect(kindSelect?.options[6]?.textContent).toBe("電話番号");
}

describe("requesting materials", () => {
  const JOB_ID = "44444444-4444-4444-8444-444444444444";
  const jobContext = {
    jobId: JOB_ID,
    title: "SRE Lead",
    assessment: null,
    fit: { kind: "pending" as const },
    reading: null,
    conditions: { occupations: [], anywhere: false },
    interest: { interested: false, mutual: false, formed: true },
  };

  it("posts file-material-request with kind, detail, note and the panel marker", async () => {
    await mount({ job: jobContext, materialRequests: [], materialAsked: null });
    const toggle = byTestId("material-request-toggle");
    expect(toggle?.textContent).toBe("共有リクエストを送る");
    await act(async () => {
      toggle?.click();
    });
    expectClosedKindVocabulary();
    const note = byTestId("material-request-note") as HTMLTextAreaElement | null;
    expect(note).not.toBeNull();
    if (note !== null) {
      note.value = "Please send the latest version";
    }
    await act(async () => {
      byTestId("material-request-submit")?.click();
    });
    const body = actionBodies.at(-1);
    expect(body?._action).toBe("file-material-request");
    expect(body?._panel).toBe("1");
    expect(body?.jobId).toBe(JOB_ID);
    expect(body?.kind).toBe("work_history");
    expect(body?.note).toBe("Please send the latest version");
  });

  async function openHandWithKind(kind: string): Promise<void> {
    await act(async () => {
      byTestId("material-request-toggle")?.click();
    });
    const select = byTestId("material-request-kind") as HTMLSelectElement | null;
    if (select === null) throw new Error("material-request-kind missing");
    await act(async () => {
      select.value = kind;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  const settle = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  it("focuses blank other details with a custom required error and allows empty details after changing kind", async () => {
    await mount({ job: jobContext, materialRequests: [], materialAsked: null });
    await openHandWithKind("other");
    const detail = byTestId("material-request-detail") as HTMLInputElement | null;
    if (detail === null) throw new Error("material-request-detail missing");
    expect(detail.required).toBe(false);
    expect(detail.closest("form")?.noValidate).toBe(true);
    expect(detail.closest("label")?.textContent).toContain("必須");
    const sent = actionBodies.length;

    await act(async () => {
      byTestId("material-request-submit")?.click();
    });
    expect(actionBodies).toHaveLength(sent);
    const error = byTestId("material-request-detail-error");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toBe("内容を入力してください。");
    expect(document.activeElement).toBe(detail);
    expect(detail.getAttribute("aria-invalid")).toBe("true");
    expect(detail.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
    expect(detail.validationMessage).toBe("");
    expect(byTestId("pool-action-error")).toBeNull();

    // Another kind needs no detail: the sentence goes, the send leaves.
    const select = byTestId("material-request-kind") as HTMLSelectElement;
    await act(async () => {
      select.value = "resume";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(byTestId("material-request-detail-error")).toBeNull();
    await act(async () => {
      byTestId("material-request-submit")?.click();
    });
    expect(actionBodies.at(-1)).toMatchObject({ _action: "file-material-request", kind: "resume" });
    expect(actionBodies.at(-1)?.detail).toBe("");
  });

  it("shows detail-specific 400 responses under the field instead of pool-action-error", async () => {
    await mount({ job: jobContext, materialRequests: [], materialAsked: null });
    await openHandWithKind("other");
    const detail = byTestId("material-request-detail") as HTMLInputElement | null;
    if (detail === null) throw new Error("material-request-detail missing");
    detail.value = "Rejected field content";
    await act(async () => {
      byTestId("material-request-submit")?.click();
    });
    await settle();
    expect(actionBodies.at(-1)?.detail).toBe("Rejected field content");
    expect(byTestId("material-request-detail-error")?.textContent).toBe("Enter the detail.");
    expect(detail.getAttribute("aria-invalid")).toBe("true");
    expect(byTestId("pool-action-error")).toBeNull();
  });

  it("shows only interview confirmation origin and pending status without ids or policy terms", async () => {
    const interviewAsk = {
      id: "55555555-5555-4555-8555-000000000001",
      origin: "interview",
      kind: "phone",
      detail: null,
      stage: null,
      note: null,
      status: "open",
      resolution: null,
      declineNote: null,
      createdAt: "2026-08-01T09:00:00.000Z",
      resolvedAt: null,
    };
    await mount({ job: jobContext, materialRequests: [interviewAsk], materialAsked: null });
    const row = byTestId("room-material-request-55555555-5555-4555-8555-000000000001");
    expect(row?.textContent).toContain("電話番号");
    expect(row?.textContent).toContain("候補者の確認待ちです");
    expect(byTestId("material-request-interview-origin")?.textContent).toBe(
      "面談の確定に伴う共有リクエストです",
    );
    expect(row?.textContent).not.toContain("+81");
    expect(row?.textContent).not.toContain("設定");
  });
});
