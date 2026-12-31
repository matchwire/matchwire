// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { DeliveryEndpointsList, type DeliveryEndpointView } from "./delivery-endpoints-list";

/**
 * The delivery endpoint list in a browser-shaped DOM: what a row says in each
 * case of its registrant and its state, and that deleting is two steps — the
 * first press sends nothing, the second sends the row's own id. Where the
 * focus goes once the row has left is the settings dialog's to show
 * (`settings-modal.interaction.test.tsx`), because the frame around the list
 * is the dialog's.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const RECEIVING: DeliveryEndpointView = {
  id: "11111111-1111-4111-8111-111111111111",
  url: "https://hooks.example.com/receiving",
  registeredAt: "2026-07-26T00:00:00.000Z",
  state: "receiving",
  registrant: { kind: "app", clientId: "client-1", name: "Claude for Hoshino" },
};
const PAUSED: DeliveryEndpointView = {
  id: "22222222-2222-4222-8222-222222222222",
  url: "https://hooks.example.com/paused",
  registeredAt: "2026-07-27T00:00:00.000Z",
  state: "paused",
  registrant: { kind: "app", clientId: "client-gone", name: null },
};
const STOPPED: DeliveryEndpointView = {
  id: "33333333-3333-4333-8333-333333333333",
  url: "https://hooks.example.com/stopped",
  registeredAt: "2026-07-28T00:00:00.000Z",
  state: "stopped",
  registrant: { kind: "unrecorded" },
};

let container: HTMLElement;
let root: Root;
let sends: Array<Record<string, string>>;
let answer: () => unknown;

async function mount(endpoints: DeliveryEndpointView[]): Promise<void> {
  sends = [];
  answer = () => ({ ok: true });
  const router = createMemoryRouter(
    [
      {
        path: "/host",
        HydrateFallback: () => null,
        Component: () => (
          <DeliveryEndpointsList
            endpoints={endpoints}
            action="/api/settings-ai"
            formatDate={(iso) => iso.slice(0, 10)}
          />
        ),
      },
      {
        path: "/api/settings-ai",
        action: async ({ request }) => {
          const form = await request.formData();
          sends.push(Object.fromEntries([...form].map(([key, value]) => [key, String(value)])));
          return answer();
        },
      },
    ],
    { initialEntries: ["/host"] },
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
  await act(async () => root.unmount());
  container.remove();
});

const byTestId = (id: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${id}']`);

async function click(id: string): Promise<void> {
  const node = byTestId(id);
  if (node === null) throw new Error(`missing ${id}`);
  await act(async () => {
    node.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it("a row shows the address, who registered it and when, and one state word, in each case", async () => {
  await mount([RECEIVING, PAUSED, STOPPED]);
  expect(byTestId("ai-delivery-endpoints")?.getAttribute("aria-label")).toBe("配信先");
  expect(byTestId("delivery-endpoints-note")?.textContent).toBe(
    "配信先は、あなたの通知イベントを受け取るmatchwireの外のアドレスです。削除するか、登録したアプリの接続を失効するまで、受け取り続けます。",
  );
  const row = (endpoint: DeliveryEndpointView) => [
    byTestId(`delivery-endpoint-url-${endpoint.id}`)?.textContent,
    byTestId(`delivery-endpoint-registrant-${endpoint.id}`)?.textContent,
    byTestId(`delivery-endpoint-state-${endpoint.id}`)?.textContent,
  ];
  expect(row(RECEIVING)).toEqual([
    "https://hooks.example.com/receiving",
    "Claude for Hoshinoが2026-07-26に登録",
    "受信中",
  ]);
  // A registration with no name, or one that is gone, reads as the app fallback.
  expect(row(PAUSED)).toEqual([
    "https://hooks.example.com/paused",
    "接続アプリケーションが2026-07-27に登録",
    "一時停止中",
  ]);
  expect(row(STOPPED)).toEqual([
    "https://hooks.example.com/stopped",
    "2026-07-28に登録。どのアプリが登録したかの記録がないため、アプリの接続を失効しても削除されません。",
    "失敗が続いたため停止中",
  ]);
});

it("deleting is two steps: the first press asks about that address and sends nothing, the second sends the row's id", async () => {
  await mount([RECEIVING, STOPPED]);
  await click(`delivery-endpoint-delete-${STOPPED.id}`);
  expect(sends).toEqual([]);
  expect(container.querySelector("[role='alertdialog']")?.textContent).toContain(
    "配信先「https://hooks.example.com/stopped」を削除しますか。この配信先への配信が止まり、配信の履歴も削除されます。",
  );

  await click(`delivery-endpoint-delete-confirm-${STOPPED.id}`);
  expect(sends).toEqual([{ _action: "delete-endpoint", endpointId: STOPPED.id }]);
  expect(byTestId("delivery-endpoints-success")?.textContent).toBe("配信先を削除しました。");
  expect(byTestId("delivery-endpoints-error")).toBeNull();
});

it("a refused delete shows the server's sentence and no success", async () => {
  await mount([RECEIVING]);
  answer = () => data({ error: "リクエストを処理できませんでした。" }, { status: 400 });
  await click(`delivery-endpoint-delete-${RECEIVING.id}`);
  await click(`delivery-endpoint-delete-confirm-${RECEIVING.id}`);
  expect(byTestId("delivery-endpoints-error")?.textContent).toBe(
    "リクエストを処理できませんでした。",
  );
  expect(byTestId("delivery-endpoints-success")).toBeNull();
});
