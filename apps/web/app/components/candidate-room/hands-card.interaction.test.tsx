// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useFetcher, useLoaderData } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { TRANSPORT_FAILED_STATUS } from "../../lib/transport-failure";
import { RoomFormEnvProvider, roomSending } from "./form-env";
import { type RoomPostData, RoomProposeCard } from "./hands-card";
import type { RoomProposalOption } from "./types";

/**
 * “Propose N selections” on a host that tells the send (the room page, the
 * panel): it spins for its own send, sits out a sibling's, and — once its send
 * is through and the rows it proposed can no longer be chosen — stays
 * unavailable with the focus the person pressed it with. jsdom leaves the
 * focus on a button that gets `disabled`, so the hand is read by its
 * attributes; that the focus stays off `body` is the real browser's to show.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB = "22222222-2222-4222-8222-222222222222";

function option(waiting: boolean): RoomProposalOption {
  return {
    jobId: JOB,
    title: "SRE Lead",
    proposable: true,
    current: waiting ? { state: "waiting", at: "2026-07-10T03:00:00.000Z" } : null,
    facts: {
      title: "SRE Lead",
      summary: null,
      baseSalary: { currency: "JPY", unit: "YEAR", min: 9_000_000, max: 12_000_000 },
      published: true,
    },
    assessment: null,
  } as unknown as RoomProposalOption;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let posts: string[];
let answers: Array<(value: unknown) => void>;
/** Whether the room's read says the row is now waiting for the person's answer. */
let proposed: boolean;

function Host({ told }: { told: boolean }) {
  const options = useLoaderData() as RoomProposalOption[];
  const fetcher = useFetcher<RoomPostData>();
  return (
    <RoomFormEnvProvider
      value={
        told
          ? { Form: fetcher.Form, answer: fetcher.data, sending: roomSending(fetcher) }
          : { Form: fetcher.Form }
      }
    >
      <fetcher.Form method="post">
        <input type="hidden" name="_action" value="star" />
        <button type="submit" data-testid="sibling">
          sibling
        </button>
      </fetcher.Form>
      <RoomProposeCard isSelf={false} options={options} terms={null} />
    </RoomFormEnvProvider>
  );
}

async function mount(told = true): Promise<void> {
  posts = [];
  answers = [];
  proposed = false;
  router = createMemoryRouter(
    [
      {
        path: "/room",
        loader: () => [option(proposed)],
        action: async ({ request }) => {
          posts.push(String((await request.formData()).get("_action")));
          return await new Promise((resolve) => answers.push(resolve));
        },
        HydrateFallback: () => null,
        Component: () => <Host told={told} />,
      },
    ],
    { initialEntries: ["/room"] },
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
  await flush();
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = container.querySelector<T>(`[data-testid='${id}']`);
  if (node === null) throw new Error(`missing ${id}`);
  return node;
}

const hand = () => byTestId<HTMLButtonElement>("room-propose-submit");

async function choose(): Promise<void> {
  await act(async () => byTestId(`room-propose-check-${JOB}`).click());
}

async function pressWithTheFocus(): Promise<void> {
  await act(async () => {
    hand().focus();
    hand().click();
  });
}

async function answer(value: unknown): Promise<void> {
  await act(async () => answers.shift()?.(value));
  await flush();
}

/** Every attribute the hand wears, so the standing face is compared whole. */
function attributes(): Record<string, string> {
  return Object.fromEntries(Array.from(hand().attributes, (attr) => [attr.name, attr.value]));
}

/** The hand that keeps the focus while unavailable: dim by `aria-disabled`, never the native attribute. */
function expectKept(): void {
  expect(hand().hasAttribute("disabled")).toBe(false);
  expect(hand().getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(hand());
}

it("spins and keeps the focus through its own send, then stays unavailable with the focus once the rows it proposed cannot be chosen", async () => {
  await mount();
  await choose();
  await pressWithTheFocus();
  expect(posts).toEqual(["propose"]);
  expect(hand().getAttribute("aria-busy")).toBe("true");
  expectKept();

  proposed = true;
  await answer({ ok: true });
  expect(hand().hasAttribute("aria-busy")).toBe(false);
  expect(hand().textContent).toBe("求人を選んで提案する");
  expectKept();

  await act(async () => byTestId("sibling").focus());
  expect(hand().hasAttribute("disabled")).toBe(true);
  expect(hand().hasAttribute("aria-disabled")).toBe(false);
});

it("sits out a sibling hand's send by the native disabled, without spinning", async () => {
  await mount();
  await choose();
  await act(async () => byTestId("sibling").click());
  expect(posts).toEqual(["star"]);
  expect(hand().hasAttribute("disabled")).toBe(true);
  expect(hand().hasAttribute("aria-busy")).toBe(false);
  await answer({ ok: true });
  expect(hand().hasAttribute("disabled")).toBe(false);
});

it.each([
  ["cut off", () => data({ transportFailed: true }, { status: TRANSPORT_FAILED_STATUS })],
  ["refused", () => data({ error: "refused" }, { status: 400 })],
])(
  "a send %s leaves the hand available with the focus, and what turns it off later is not kept",
  async (_name, reply) => {
    await mount();
    await choose();
    await pressWithTheFocus();
    await answer(reply());
    expect(hand().hasAttribute("disabled")).toBe(false);
    expect(hand().hasAttribute("aria-disabled")).toBe(false);
    expect(hand().textContent).toBe("選んだ1件を提案する");
    expect(document.activeElement).toBe(hand());

    // The row leaves the choosable set with the focus still on the hand (a
    // colleague's proposal read in): this is not that press's answer.
    proposed = true;
    await act(async () => router.revalidate());
    await flush();
    expect(hand().textContent).toBe("求人を選んで提案する");
    expect(hand().hasAttribute("disabled")).toBe(true);
    expect(hand().hasAttribute("aria-disabled")).toBe(false);
  },
);

it("standing still, wears what it wore before the send had a face", async () => {
  await mount();
  expect(attributes()).toEqual({
    type: "submit",
    class: hand().className,
    disabled: "",
    "data-testid": "room-propose-submit",
  });
  await choose();
  expect(attributes()).toEqual({
    type: "submit",
    class: hand().className,
    "data-testid": "room-propose-submit",
  });
});

it("a host that tells no send keeps the hand as it stood: nothing is kept", async () => {
  await mount(false);
  await choose();
  await pressWithTheFocus();
  expect(hand().hasAttribute("aria-busy")).toBe(false);
  expect(hand().hasAttribute("aria-disabled")).toBe(false);
  proposed = true;
  await answer({ ok: true });
  expect(hand().hasAttribute("disabled")).toBe(true);
  expect(hand().hasAttribute("aria-disabled")).toBe(false);
});
