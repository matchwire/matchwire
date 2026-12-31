// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import jaMaterialRequests from "../locales/ja/materialRequests.json";
import type { MaterialRoomView } from "../material-room.server";
import { toastWords } from "../testing/toast-words";
import { MaterialRoomSection } from "./material-room-section";
import { Toaster } from "./ui/toast";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";
const REQUEST_ID = "33333333-3333-4333-8333-333333333333";
const MATERIAL_ID = "44444444-4444-4444-8444-444444444444";

let profileBodies: Record<string, string>[] = [];
let decisionBodies: Record<string, string>[] = [];

const subject = { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" };

function view(overrides: Partial<MaterialRoomView> = {}): MaterialRoomView {
  return {
    granteeOrganizationId: ORG_ID,
    jobId: JOB_ID,
    states: [
      {
        id: MATERIAL_ID,
        label: "Resume.pdf",
        kind: "file_document",
        state: "none",
        canShare: true,
      },
      {
        id: "44444444-4444-4444-8444-000000000001",
        label: "granted.pdf",
        kind: "file_document",
        state: "granted",
        canShare: true,
      },
      {
        id: "44444444-4444-4444-8444-000000000003",
        label: "stopped.pdf",
        kind: "file_document",
        state: "withdrawn",
        canShare: true,
      },
    ],
    requests: [
      {
        id: REQUEST_ID,
        jobId: JOB_ID,
        agreementId: null,
        origin: "adhoc",
        kind: "portfolio",
        detail: null,
        stage: null,
        note: "Please send the latest version",
        status: "open",
        resolution: null,
        declineNote: null,
        resolvedMaterialId: null,
        resolvedMaterialLabel: null,
        createdAt: new Date("2026-08-01T09:00:00.000Z"),
        resolvedAt: null,
      },
      {
        id: "33333333-3333-4333-8333-000000000001",
        jobId: JOB_ID,
        agreementId: null,
        origin: "declaration",
        kind: "resume",
        detail: null,
        stage: "scheduling",
        note: null,
        status: "declined",
        resolution: null,
        declineNote: null,
        resolvedMaterialId: null,
        resolvedMaterialLabel: null,
        createdAt: new Date("2026-07-01T09:00:00.000Z"),
        resolvedAt: new Date("2026-07-02T09:00:00.000Z"),
      },
    ],
    boundary: null,
    policies: { identity: "on_match", email: "on_scheduling", phone: "on_scheduling" },
    contact: { email: "taro@example.com", phone: null },
    ...overrides,
  };
}

let container: HTMLElement;
let root: Root;
/** Redraws the section with what the room's re-read brings after an answer. */
let showView: (next: MaterialRoomView) => void = () => {};

async function mount(
  sectionView: MaterialRoomView | null,
  /** What /profile answers the share with (the route's `clientAction` shape on a cut-off send). */
  profileAnswer: () => unknown = () => ({ ok: true }),
): Promise<void> {
  function Host() {
    const [shown, show] = useState(sectionView);
    showView = show;
    // The room is open — the sharing-end clock has not closed it.
    return <MaterialRoomSection view={shown} subject={subject} roomClosed={false} />;
  }
  const router = createMemoryRouter(
    [
      { path: "/", Component: Host },
      {
        path: "/profile",
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          profileBodies.push(body);
          return profileAnswer();
        },
        Component: () => null,
      },
      {
        path: "/decisions",
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          decisionBodies.push(body);
          return { ok: true };
        },
        Component: () => null,
      },
    ],
    { initialEntries: ["/"] },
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
}

afterEach(async () => {
  // Drain the module-level toast store so entries never leak into the next test.
  for (const close of Array.from(
    document.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  await act(async () => {
    root.unmount();
  });
  container.remove();
  profileBodies = [];
  decisionBodies = [];
  vi.restoreAllMocks();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

describe("candidate room documents", () => {
  it("shows chips only for three recorded states and offers sharing only for none or withdrawn", async () => {
    await mount(view());
    const section = byTestId("material-room");
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("この会社への共有");
    expect(section?.textContent).not.toContain("この会社への資料");
    expect(section?.textContent).toContain("未共有");
    expect(section?.textContent).toContain("共有中");
    expect(section?.textContent).toContain("停止中");
    // The retired policy-based chip named an open that never happened.
    expect(section?.textContent).not.toContain("設定により開放中");
    expect(byTestId(`material-room-share-now-${MATERIAL_ID}`)).not.toBeNull();
    expect(byTestId("material-room-share-now-44444444-4444-4444-8444-000000000003")).not.toBeNull();
    expect(byTestId("material-room-share-now-44444444-4444-4444-8444-000000000001")).toBeNull();
  });

  it("names shared or deleted materials on resolved rows and omits the label without a material ID", async () => {
    const base = view();
    const declined = base.requests[1];
    if (declined === undefined) throw new Error("fixture: declined row missing");
    await mount(
      view({
        requests: [
          {
            ...declined,
            id: "33333333-3333-4333-8333-000000000011",
            kind: "resume",
            status: "fulfilled",
            resolution: "grant",
            resolvedMaterialId: "44444444-4444-4444-8444-000000000001",
            resolvedMaterialLabel: "granted.pdf",
          },
          {
            ...declined,
            id: "33333333-3333-4333-8333-000000000012",
            kind: "portfolio",
            status: "fulfilled",
            resolution: "grant",
            resolvedMaterialId: "44444444-4444-4444-8444-000000000009",
            resolvedMaterialLabel: null,
          },
          declined,
        ],
      }),
    );
    const granted = byTestId("material-room-resolved-33333333-3333-4333-8333-000000000011");
    expect(granted?.textContent).toContain("共有された資料: granted.pdf");
    const deleted = byTestId("material-room-resolved-33333333-3333-4333-8333-000000000012");
    expect(deleted?.textContent).toContain("共有された資料: 削除済み");
    const declinedRow = byTestId(`material-room-resolved-${declined.id}`);
    expect(declinedRow?.textContent).not.toContain("共有された資料");
    const sentences = container.querySelectorAll('[data-testid="material-room-resolved-material"]');
    expect(sentences).toHaveLength(2);
    // The name is a file name a person typed: it breaks inside the row.
    for (const sentence of sentences) expect(sentence.classList).toContain("wrap-anywhere");
  });

  it("omits the entire section for null to avoid revealing empty requests or library data", async () => {
    await mount(null);
    expect(byTestId("material-room")).toBeNull();
  });

  it("posts grant-material-share to /profile after both warnings are confirmed", async () => {
    await mount(view());
    await act(async () => {
      byTestId(`material-room-share-now-${MATERIAL_ID}`)?.click();
    });
    // The armed face carries both file-reality warnings before the verb.
    const confirm = byTestId(`material-room-share-confirm-${MATERIAL_ID}`);
    expect(confirm).not.toBeNull();
    expect(document.body.textContent).toContain(
      "ファイルには項目ごとの共有設定が適用されません。住所・顔写真・現職名などもそのまま相手に見えます。",
    );
    expect(document.body.textContent).toContain("ダウンロードされたファイルは取り戻せません。");
    await act(async () => {
      confirm?.click();
    });
    expect(profileBodies).toHaveLength(1);
    expect(profileBodies[0]).toMatchObject({
      _action: "grant-material-share",
      sourceId: MATERIAL_ID,
      granteeOrganizationId: ORG_ID,
    });
    expect(decisionBodies).toHaveLength(0);
  });

  it("reports only a send failure and retains the share action when disconnected before a decision (D-248)", async () => {
    await mount(view(), () => data({ transportFailed: true as const }, { status: 503 }));
    await act(async () => {
      byTestId(`material-room-share-now-${MATERIAL_ID}`)?.click();
    });
    await act(async () => {
      byTestId(`material-room-share-confirm-${MATERIAL_ID}`)?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(profileBodies).toHaveLength(1);
    const words = Array.from(document.querySelectorAll("[data-testid='toast']")).map(toastWords);
    expect(words).toEqual([jaCommon.error.sendFailed]);
    expect(words.join("")).not.toContain(jaMaterialRequests.room.shared);
    // The armed confirm stays as the pressed hand — it IS the retry (D-248).
    expect(byTestId(`material-room-share-confirm-${MATERIAL_ID}`)).not.toBeNull();
  });

  it("reports an oversized submission instead of generic delivery failure in the same toast", async () => {
    await mount(view(), () =>
      data({ transportFailed: true as const, tooLarge: true as const }, { status: 503 }),
    );
    await act(async () => {
      byTestId(`material-room-share-now-${MATERIAL_ID}`)?.click();
    });
    await act(async () => {
      byTestId(`material-room-share-confirm-${MATERIAL_ID}`)?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const words = Array.from(document.querySelectorAll("[data-testid='toast']")).map(toastWords);
    expect(words).toEqual([jaCommon.error.sendTooLarge]);
    expect(byTestId(`material-room-share-confirm-${MATERIAL_ID}`)).not.toBeNull();
  });

  it("posts open request refusals to /decisions and shows prior declines as chips", async () => {
    await mount(view());
    // The resolved history is visible (including declines).
    expect(byTestId("material-room-resolved-33333333-3333-4333-8333-000000000001")).not.toBeNull();
    expect(document.body.textContent).toContain("辞退");
    // The open ask carries the company note and the card's decline verb.
    expect(document.body.textContent).toContain("会社からの一言: Please send the latest version");
    await act(async () => {
      byTestId("decision-material-decline")?.click();
    });
    expect(decisionBodies).toHaveLength(1);
    expect(decisionBodies[0]).toMatchObject({
      _action: "decide",
      kind: "material",
      requestId: REQUEST_ID,
      decision: "rejected",
    });
    expect(profileBodies).toHaveLength(0);
  });

  it("explains name sharing by policy and posts approval without a subject, library or warnings", async () => {
    const IDENTITY_REQUEST_ID = "22222222-2222-4222-8222-000000000009";
    const base = view();
    await mount(
      view({
        policies: { identity: "private", email: "on_scheduling", phone: "on_scheduling" },
        requests: [
          {
            ...base.requests[0]!,
            id: IDENTITY_REQUEST_ID,
            kind: "identity",
            note: null,
          },
        ],
      }),
    );
    expect(byTestId("material-room-subject-why")?.textContent).toBe(
      "自動では応じない設定のため、ここで確認をお願いします。",
    );
    expect(document.body.textContent).toContain(
      "この企業に氏名を含むプロフィール全体を共有します。",
    );
    expect(document.body.textContent).not.toContain("ダウンロードされたファイルは取り戻せません。");
    expect(
      document.querySelector(`[data-testid='decision-material-option-${MATERIAL_ID}']`),
    ).toBeNull();
    await act(async () => {
      byTestId("decision-material-share")?.click();
    });
    expect(decisionBodies).toHaveLength(1);
    expect(decisionBodies[0]).toMatchObject({
      _action: "decide",
      kind: "material",
      requestId: IDENTITY_REQUEST_ID,
      decision: "approved",
    });
    // The row's kind picks the verb on the server: the form names no subject.
    expect(decisionBodies[0]).not.toHaveProperty("subject");
    expect(decisionBodies[0]).not.toHaveProperty("sourceId");
  });

  it("posts approval with the selected library sourceId for an open request", async () => {
    await mount(view());
    const option = document.querySelector<HTMLInputElement>(
      `[data-testid='decision-material-option-${MATERIAL_ID}'] input`,
    );
    expect(option).not.toBeNull();
    await act(async () => {
      option?.click();
    });
    await act(async () => {
      byTestId("decision-material-share")?.click();
    });
    expect(decisionBodies).toHaveLength(1);
    expect(decisionBodies[0]).toMatchObject({
      _action: "decide",
      kind: "material",
      requestId: REQUEST_ID,
      decision: "approved",
      sourceId: MATERIAL_ID,
    });
  });

  it.each(["granted", "withdrawn"] as const)(
    "keeps rows without shareable originals (%s) in history without offering selection or immediate sharing",
    async (state) => {
      const REFUSED_ID = "44444444-4444-4444-8444-000000000009";
      const base = view();
      await mount(
        view({
          states: [
            ...base.states,
            {
              id: REFUSED_ID,
              label: "rirekisho-noext",
              kind: "file_document",
              state,
              canShare: false,
            },
          ],
        }),
      );
      expect(byTestId(`material-room-state-${REFUSED_ID}`)?.textContent).toContain(
        "rirekisho-noext",
      );
      expect(byTestId(`material-room-share-now-${REFUSED_ID}`)).toBeNull();
      // Every other row that is not shared keeps its own button.
      expect(
        [...document.querySelectorAll("[data-testid^='material-room-share-now-']")].map((button) =>
          button.getAttribute("data-testid"),
        ),
      ).toEqual(
        base.states
          .filter((entry) => entry.state === "none" || entry.state === "withdrawn")
          .map((entry) => `material-room-share-now-${entry.id}`),
      );
      expect(byTestId(`decision-material-option-${REFUSED_ID}`)).toBeNull();
      expect(
        [...document.querySelectorAll("[data-testid^='decision-material-option-']")].map((option) =>
          option.getAttribute("data-testid"),
        ),
      ).toEqual(base.states.map((state) => `decision-material-option-${state.id}`));
      expect(byTestId("decision-material-picker")?.textContent).toContain(
        "共有する資料を選んでください",
      );
    },
  );

  it("offers all legacy unmarked rows during deployment transitions and leaves validation to the server", async () => {
    const base = view();
    const legacy = base.states.map(({ canShare: _dropped, ...state }) => state);
    await mount(view({ states: legacy as MaterialRoomView["states"] }));
    expect(document.querySelectorAll("[data-testid^='decision-material-option-']")).toHaveLength(
      base.states.length,
    );
  });

  it("shows an empty library heading without choices when no original can be shared", async () => {
    const REFUSED_ID = "44444444-4444-4444-8444-000000000009";
    await mount(
      view({
        states: [
          {
            id: REFUSED_ID,
            label: "rirekisho-noext",
            kind: "file_document",
            state: "withdrawn",
            canShare: false,
          },
        ],
      }),
    );
    expect(byTestId(`material-room-state-${REFUSED_ID}`)).not.toBeNull();
    expect(byTestId(`material-room-share-now-${REFUSED_ID}`)).toBeNull();
    expect(document.querySelectorAll("[data-testid^='decision-material-option-']")).toHaveLength(0);
    const picker = byTestId("decision-material-picker");
    expect(picker?.querySelector("legend")?.textContent).toBe(
      "まだ資料がありません。ファイルをアップロードして共有できます。",
    );
    expect(byTestId("decision-material-file")).not.toBeNull();
    expect(byTestId("decision-material-share")).not.toBeNull();
  });

  it("shows profile access and choices instead of a file field when file responses are disabled", async () => {
    const base = view();
    await mount(view({ canAnswerWithFile: false }));
    expect(byTestId("decision-material-file")).toBeNull();
    expect(document.querySelector("input[type='file']")).toBeNull();
    const door = byTestId("decision-material-add-in-profile");
    expect(door?.textContent).toBe("プロフィールでテキストを貼り付けて資料を追加する");
    expect(door?.getAttribute("href")).toBe("/profile");
    const picker = byTestId("decision-material-picker");
    expect(picker?.querySelector("legend")?.textContent).toBe("共有する資料を選んでください");
    expect(document.querySelectorAll("[data-testid^='decision-material-option-']")).toHaveLength(
      base.states.length,
    );
  });

  it("keeps decline with an empty library heading when uploads are disabled and no material is shareable", async () => {
    await mount(
      view({
        canAnswerWithFile: false,
        states: [
          {
            id: "44444444-4444-4444-8444-000000000009",
            label: "resume.json",
            kind: "file_json_resume",
            state: "none",
            canShare: false,
          },
        ],
      }),
    );
    const picker = byTestId("decision-material-picker");
    expect(picker?.querySelector("legend")?.textContent).toBe("共有できる資料がまだありません。");
    expect(picker?.textContent).not.toContain("ファイルをアップロードして共有できます。");
    expect(document.querySelectorAll("[data-testid^='decision-material-option-']")).toHaveLength(0);
    expect(byTestId("decision-material-file")).toBeNull();
    expect(byTestId("decision-material-add-in-profile")?.getAttribute("href")).toBe("/profile");
    expect((byTestId("decision-material-share") as HTMLButtonElement | null)?.disabled).toBe(true);
    expect(byTestId("decision-material-decline")).not.toBeNull();
  });

  it("shows a file field without profile navigation when uploads are explicitly supported", async () => {
    await mount(view({ canAnswerWithFile: true }));
    expect(byTestId("decision-material-file")).not.toBeNull();
    expect(byTestId("decision-material-add-in-profile")).toBeNull();
  });

  it("offers phone setup and decline without a number and shares a contact number without a subject", async () => {
    const PHONE_REQUEST_ID = "22222222-2222-4222-8222-000000000010";
    const base = view();
    const phoneAsk = {
      ...base.requests[0]!,
      id: PHONE_REQUEST_ID,
      kind: "phone" as const,
      origin: "interview" as const,
      note: null,
    };
    await mount(view({ requests: [phoneAsk] }));
    expect(byTestId("material-room-subject-why")?.textContent).toBe(
      "Acme Ltd.との面談が確定しました。",
    );
    expect(byTestId("material-room-contact-value")).toBeNull();
    expect(byTestId("decision-material-share")).toBeNull();
    const link = byTestId("decision-material-register-phone") as HTMLAnchorElement | null;
    expect(link?.textContent).toBe("電話番号を追加する");
    expect(link?.getAttribute("href")).toBe("/?settings=account");
    expect(byTestId("decision-material-decline")).not.toBeNull();
    expect(document.body.textContent).not.toContain("戻");
    expect(document.body.textContent).not.toContain("ダウンロードされたファイルは取り戻せません。");
    await act(async () => {
      root.unmount();
    });
    container.remove();

    await mount(
      view({
        requests: [phoneAsk],
        contact: {
          email: "taro@example.com",
          phone: { display: "+81 9012345678", contactUse: true },
        },
      }),
    );
    expect(byTestId("material-room-contact-value")?.textContent).toBe("+81 9012345678");
    expect(byTestId("decision-material-register-phone")).toBeNull();
    await act(async () => {
      byTestId("decision-material-share")?.click();
    });
    expect(decisionBodies).toHaveLength(1);
    expect(decisionBodies[0]).toMatchObject({
      _action: "decide",
      kind: "material",
      requestId: PHONE_REQUEST_ID,
      decision: "approved",
    });
    expect(decisionBodies[0]).not.toHaveProperty("subject");
    expect(decisionBodies[0]).not.toHaveProperty("sourceId");
  });
});

describe("focus during immediate sharing and after the action disappears", () => {
  const SHARE_NOW = `material-room-share-now-${MATERIAL_ID}`;
  const SHARE_CONFIRM = `material-room-share-confirm-${MATERIAL_ID}`;
  const OTHER_SHARE_NOW = "material-room-share-now-44444444-4444-4444-8444-000000000003";

  const beat = (): Promise<void> =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    });

  /** Opens the question, puts the person on the confirming hand and presses it over a held send. */
  async function pressShareOverHeldSend(): Promise<{
    confirm: HTMLElement;
    answer: (data: unknown, then?: () => void) => Promise<void>;
  }> {
    let release!: (data: unknown) => void;
    await mount(view(), () => new Promise((resolve) => (release = resolve)));
    await act(async () => byTestId(SHARE_NOW)?.click());
    await beat();
    const confirm = byTestId(SHARE_CONFIRM);
    if (confirm === null) throw new Error("confirm missing");
    confirm.focus();
    await act(async () => confirm.click());
    return {
      confirm,
      answer: async (data, then) => {
        await act(async () => {
          release(data);
          await new Promise((resolve) => setTimeout(resolve, 0));
          then?.();
        });
        await beat();
        await beat();
      },
    };
  }

  it("keeps the spinning action focused without affecting other rows and focuses the section on success", async () => {
    const { confirm, answer } = await pressShareOverHeldSend();
    expect(confirm.getAttribute("aria-busy")).toBe("true");
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    expect(confirm.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(confirm);
    // Each row holds its own send: the other rows take presses.
    expect(byTestId(OTHER_SHARE_NOW)?.hasAttribute("disabled")).toBe(false);

    const shared = view();
    await answer({ ok: true }, () =>
      showView({
        ...shared,
        states: shared.states.map((state) =>
          state.id === MATERIAL_ID ? { ...state, state: "granted" } : state,
        ),
      }),
    );
    expect(confirm.isConnected).toBe(false);
    const section = byTestId("material-room");
    expect(section?.getAttribute("aria-labelledby")).toBe(section?.querySelector("h2")?.id);
    expect(document.activeElement).toBe(section);
  });

  it("stops spinning and keeps focus on the action after refusal", async () => {
    const { confirm, answer } = await pressShareOverHeldSend();
    expect(confirm.getAttribute("aria-busy")).toBe("true");
    expect(confirm.hasAttribute("disabled")).toBe(false);
    await answer(data({ error: "Could not share." }, { status: 400 }));
    expect(confirm.isConnected).toBe(true);
    expect(confirm.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(confirm);
  });

  it("stops spinning and keeps focus on the action after disconnection", async () => {
    const { confirm, answer } = await pressShareOverHeldSend();
    expect(confirm.getAttribute("aria-busy")).toBe("true");
    expect(confirm.hasAttribute("disabled")).toBe(false);
    await answer(data({ transportFailed: true as const }, { status: 503 }));
    expect(confirm.isConnected).toBe(true);
    expect(confirm.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(confirm);
  });

  it("focuses the materials section instead of the page heading when an answered request disappears", async () => {
    await mount(view());
    const decline = byTestId("decision-material-decline");
    decline?.focus();
    await act(async () => decline?.click());
    const answered = view();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      showView({
        ...answered,
        requests: answered.requests.map((entry) =>
          entry.id === REQUEST_ID
            ? { ...entry, status: "declined", resolvedAt: new Date("2026-08-02T09:00:00.000Z") }
            : entry,
        ),
      });
    });
    await beat();
    await beat();
    expect(byTestId(`material-room-request-${REQUEST_ID}`)).toBeNull();
    expect(document.activeElement).toBe(byTestId("material-room"));
  });
});
