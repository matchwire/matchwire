// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { useSendAnnouncer } from "./send-status";

// A repeated announcement still needs a new DOM node for assistive technology to notice it.

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let handle: { announce: (text: string) => void; clear: () => void } | null = null;

function Harness() {
  const { announce, clear, region } = useSendAnnouncer("send-status");
  handle = { announce, clear };
  return <form>{region}</form>;
}

let container: HTMLElement;
let root: Root;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  handle = null;
});

async function mount(): Promise<void> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Harness />);
  });
}

const region = (): HTMLElement => {
  const node = container.querySelector<HTMLElement>("[data-testid='send-status']");
  if (node === null) throw new Error("region missing");
  return node;
};
const span = (): Element | null => region().querySelector("span");

it("mounts an empty sr-only status, replaces the span for repeated announcements and preserves it on clear (AC1)", async () => {
  await mount();
  if (handle === null) throw new Error("hook not rendered");
  expect(region().getAttribute("role")).toBe("status");
  expect(region().getAttribute("aria-live")).toBe("polite");
  expect(region().getAttribute("aria-atomic")).toBe("true");
  expect(region().classList.contains("sr-only")).toBe(true);
  expect(region().textContent).toBe("");
  const empty = span();
  expect(empty).not.toBeNull();

  await act(async () => handle?.announce("a"));
  expect(region().textContent).toBe("a");
  const first = span();
  expect(first).not.toBe(empty);

  // The same sentence again is a new node — a DOM addition the reader speaks.
  await act(async () => handle?.announce("a"));
  expect(region().textContent).toBe("a");
  const second = span();
  expect(second).not.toBe(first);

  // clear empties without speaking: no new span, and a second clear is a no-op.
  await act(async () => handle?.clear());
  expect(region().textContent).toBe("");
  expect(span()).toBe(second);
  await act(async () => handle?.clear());
  expect(span()).toBe(second);

  // The next announcement after a clear still lands on a fresh key.
  await act(async () => handle?.announce("b"));
  expect(region().textContent).toBe("b");
  expect(span()).not.toBe(second);
});
