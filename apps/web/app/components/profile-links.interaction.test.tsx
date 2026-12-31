// @vitest-environment jsdom
import type { CandidateProfile } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { guardTransport } from "../lib/transport-failure";
import { expectImeEnterContract } from "../testing/ime-interaction-test-utils";
import { LinksSection } from "./profile-links";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The IME case reads the sent fields straight off a fake fetcher; the rest run a real router. */
const fake = vi.hoisted(() => ({ on: true, submit: vi.fn() }));
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: (...args: Parameters<typeof actual.useFetcher>) => {
      if (fake.on) return { state: "idle", data: undefined, submit: fake.submit };
      // biome-ignore lint/correctness/useHookAtTopLevel: `fake.on` is fixed for a mount's whole life, so a component's hook order never changes.
      return actual.useFetcher(...args);
    },
    useRevalidator: () => {
      if (fake.on) return { state: "idle", revalidate: vi.fn() };
      // biome-ignore lint/correctness/useHookAtTopLevel: as above.
      return actual.useRevalidator();
    },
  };
});

const basics: CandidateProfile["basics"] = { name: "Hana Smith" };
const URL = "https://portfolio.example.com/hanako";

it("LinksSection saves only on plain Enter and ignores three IME sequences (AC1)", async () => {
  fake.on = true;
  await expectImeEnterContract({
    view: () => (
      <I18nextProvider i18n={jaTestInstance()}>
        <LinksSection basics={basics} version={7} />
      </I18nextProvider>
    ),
    inputTestId: "links-url-input",
    value: URL,
    reset: () => fake.submit.mockClear(),
    assertBlocked: () => expect(fake.submit).not.toHaveBeenCalled(),
    assertAllowed: () => {
      expect(fake.submit).toHaveBeenCalledTimes(1);
      const fields = fake.submit.mock.calls[0]?.[0] as FormData;
      expect(fields.get("_action")).toBe("update-basics");
      expect(fields.get("expectedVersion")).toBe("7");
      expect(JSON.parse(String(fields.get("basics")))).toEqual({
        name: "Hana Smith",
        profiles: [{ network: "web", url: URL }],
      });
    },
  });
});

describe("spinning only the activated action and focusing Links after removal", () => {
  let container: HTMLElement;
  let root: Root;
  let pending: Array<{ resolve: (value: unknown) => void; reject: (reason: unknown) => void }>;
  let redraw: (next: CandidateProfile["basics"]) => void = () => {};
  const THREE: CandidateProfile["basics"] = {
    ...basics,
    profiles: [
      { network: "web", url: "https://a.example.com/" },
      { network: "web", url: "https://b.example.com/" },
      { network: "web", url: "https://c.example.com/" },
    ],
  };

  function Host() {
    const [current, setCurrent] = useState(THREE);
    redraw = setCurrent;
    return <LinksSection basics={current} version={1} />;
  }

  async function mount(): Promise<void> {
    fake.on = false;
    pending = [];
    const router = createMemoryRouter(
      [
        {
          path: "/profile",
          loader: () => ({}),
          action: () =>
            guardTransport(
              () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
            ),
          HydrateFallback: () => null,
          element: <Host />,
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
    await flush();
  }

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    fake.on = true;
  });

  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  /** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
  async function beat(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  const byTestId = (testId: string): HTMLElement => {
    const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
    if (element === null) throw new Error(`${testId} not rendered`);
    return element;
  };

  it("spins only the first Delete and focuses the section instead of the next button on removal", async () => {
    await mount();
    const pressed = byTestId("links-remove-0");
    pressed.focus();
    await act(async () => pressed.click());
    await flush();
    expect(pressed.getAttribute("aria-busy")).toBe("true");
    expect(pressed.getAttribute("aria-disabled")).toBe("true");
    expect(pressed.hasAttribute("disabled")).toBe(false);
    expect(byTestId("links-remove-1").hasAttribute("disabled")).toBe(true);
    expect(byTestId("links-remove-1").hasAttribute("aria-busy")).toBe(false);
    expect(byTestId("links-add").hasAttribute("disabled")).toBe(true);
    expect(byTestId("links-add").hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(pressed);

    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    await act(async () => redraw({ ...THREE, profiles: THREE.profiles?.slice(1) }));
    await beat();
    expect(pressed.isConnected).toBe(false);
    expect(document.activeElement).toBe(byTestId("links"));
    expect(byTestId("links").getAttribute("aria-labelledby")).toBe("section-links-heading");
  });

  it("removes the activated legacy row among identical entries without URLs and focuses the section", async () => {
    const same = { network: "github", username: "octo" };
    const DUPES: CandidateProfile["basics"] = { ...basics, profiles: [same, same, same] };
    await mount();
    await act(async () => redraw(DUPES));
    await flush();
    const first = byTestId("links-remove-0");
    const pressed = byTestId("links-remove-1");
    const last = byTestId("links-remove-2");
    pressed.focus();
    await act(async () => pressed.click());
    await flush();
    expect(pressed.getAttribute("aria-busy")).toBe("true");

    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    await act(async () => redraw({ ...DUPES, profiles: [same, same] }));
    await beat();
    expect(pressed.isConnected).toBe(false);
    expect(byTestId("links-remove-0")).toBe(first);
    expect(byTestId("links-remove-1")).toBe(last);
    expect(document.activeElement).toBe(byTestId("links"));
  });

  it("keeps focus on Delete when network failure leaves the row in place", async () => {
    await mount();
    const pressed = byTestId("links-remove-0");
    pressed.focus();
    await act(async () => pressed.click());
    await act(async () => pending[0]?.reject(new TypeError("Failed to fetch")));
    await flush();
    await beat();
    expect(byTestId("links-remove-0")).toBe(pressed);
    expect(pressed.hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(pressed);
  });

  it("spins Add link for clicks and Enter while retaining input focus on Enter", async () => {
    await mount();
    const input = byTestId("links-url-input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "https://d.example.com/");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.focus();
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    await flush();
    expect(byTestId("links-add").getAttribute("aria-busy")).toBe("true");
    expect(byTestId("links-remove-0").hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(input);
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(byTestId("links-add").hasAttribute("aria-busy")).toBe(false);

    await act(async () => {
      setter?.call(input, "https://e.example.com/");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const add = byTestId("links-add");
    add.focus();
    await act(async () => add.click());
    await flush();
    expect(add.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(add);
    await act(async () => pending[1]?.resolve({ ok: true, version: 3 }));
    await flush();
    expect(document.activeElement).toBe(add);
  });
});
