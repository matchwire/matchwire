import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const SOURCE = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

type Client = { focus?: () => Promise<string>; navigate?: (url: string) => Promise<unknown> };

/** Run the static worker against a stub `self` and fire one notification click. */
async function clickNotification(windows: Client[], url?: string) {
  const listeners = new Map<string, (event: unknown) => void>();
  const openWindow = vi.fn(async () => "opened");
  const self = {
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    clients: { matchAll: async () => windows, openWindow },
  };
  runInNewContext(SOURCE, { self });
  let settled: Promise<unknown> = Promise.resolve();
  listeners.get("notificationclick")?.({
    notification: { close: vi.fn(), data: url === undefined ? undefined : { url } },
    waitUntil: (promise: Promise<unknown>) => {
      settled = promise;
    },
  });
  return { result: await settled, openWindow };
}

it("notificationclick navigates and focuses the first focusable open tab", async () => {
  const unfocusable: Client = { navigate: vi.fn(async () => undefined) };
  const tab = {
    focus: vi.fn(async () => "focused"),
    navigate: vi.fn(async () => undefined),
  };
  const { result, openWindow } = await clickNotification([unfocusable, tab], "/engagements/1");
  expect(result).toBe("focused");
  expect(unfocusable.navigate).not.toHaveBeenCalled();
  expect(tab.navigate).toHaveBeenCalledWith("/engagements/1");
  expect(openWindow).not.toHaveBeenCalled();
});

it("notificationclick opens a window when no tab can take focus", async () => {
  const { result, openWindow } = await clickNotification([{}], undefined);
  expect(result).toBe("opened");
  expect(openWindow).toHaveBeenCalledWith("/");
});
