// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it } from "vitest";
import { useInPageSave } from "./use-in-page-save";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let received: Array<Record<string, unknown>>;
let retried: boolean[];
let resends: string[];
// While set, the action waits on it: the send stays in flight.
let hold: Promise<void> | null;
let container: HTMLElement;
let root: Root;

function Host({ asSent = false }: { asSent?: boolean }) {
  const { submitSave, submitPayload, retry } = useInPageSave<{ ok: true }>(() => null);
  return (
    <form
      method="post"
      onSubmit={(event) =>
        submitSave(event, {
          ...(asSent ? { resend: "as-sent" } : {}),
          onResend: () => resends.push("form"),
        })
      }
    >
      <input type="hidden" name="_action" value="set-status" />
      <input type="text" name="note" defaultValue="" data-testid="note" />
      <button type="submit" name="status" value="in_progress" data-testid="send" />
      <button
        type="button"
        data-testid="retry"
        onClick={() => {
          retried.push(retry());
        }}
      />
      <button
        type="button"
        data-testid="plain"
        onClick={() => {
          const payload = new FormData();
          payload.append("_action", "remove");
          submitPayload(payload);
        }}
      />
    </form>
  );
}

async function mount(asSent = false): Promise<void> {
  received = [];
  retried = [];
  resends = [];
  hold = null;
  const router = createMemoryRouter(
    [
      {
        path: "/",
        action: async ({ request }) => {
          if (hold !== null) await hold;
          received.push(Object.fromEntries((await request.formData()).entries()));
          return { ok: true };
        },
        Component: () => <Host asSent={asSent} />,
      },
    ],
    { initialEntries: ["/"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<RouterProvider router={router} />);
  });
  await flush();
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(testId: string): Promise<void> {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  await act(async () => {
    element.click();
  });
}

it("resends the last submission including submitter name and value on retry", async () => {
  await mount();
  await click("send");
  await flush();
  expect(received).toEqual([{ _action: "set-status", note: "", status: "in_progress" }]);

  await click("retry");
  await flush();
  expect(retried).toEqual([true]);
  expect(received).toEqual([
    { _action: "set-status", note: "", status: "in_progress" },
    { _action: "set-status", note: "", status: "in_progress" },
  ]);
});

it("resends fields edited after failure", async () => {
  await mount();
  await click("send");
  await flush();
  const note = container.querySelector<HTMLInputElement>("[data-testid='note']");
  if (note === null) throw new Error("note missing");
  note.value = "Rewrite";
  await click("retry");
  await flush();
  expect(received[1]).toEqual({ _action: "set-status", note: "Rewrite", status: "in_progress" });
});

it("rereads the same form after repeated failures to include intervening edits", async () => {
  await mount();
  await click("send");
  await flush();
  const note = container.querySelector<HTMLInputElement>("[data-testid='note']");
  if (note === null) throw new Error("note missing");
  note.value = "First attempt";
  await click("retry");
  await flush();
  note.value = "Second attempt";
  await click("retry");
  await flush();
  expect(retried).toEqual([true, true]);
  expect(received.map((post) => post.note)).toEqual(["", "First attempt", "Second attempt"]);
  expect(received[2]).toEqual({
    _action: "set-status",
    note: "Second attempt",
    status: "in_progress",
  });
});

it("resends original values despite edits with resend set to as-sent", async () => {
  await mount(true);
  await click("send");
  await flush();
  const note = container.querySelector<HTMLInputElement>("[data-testid='note']");
  if (note === null) throw new Error("note missing");
  note.value = "Rewrite";
  await click("retry");
  await flush();
  expect(received).toEqual([
    { _action: "set-status", note: "", status: "in_progress" },
    { _action: "set-status", note: "", status: "in_progress" },
  ]);
});

it("returns false without sending when there is no previous submission", async () => {
  await mount();
  await click("retry");
  await flush();
  expect(retried).toEqual([false]);
  expect(received).toEqual([]);
});

it("records accepted retries once and skips pending, absent or unrecorded submissions", async () => {
  await mount();
  await click("retry");
  await flush();
  expect(retried).toEqual([false]);
  expect(resends).toEqual([]);

  await click("send");
  await flush();
  // Pressing is not a resend.
  expect(resends).toEqual([]);
  await click("retry");
  await flush();
  // A second cut: the resend stays the last send, its record with it.
  await click("retry");
  await flush();
  expect(retried).toEqual([false, true, true]);
  expect(resends).toEqual(["form", "form"]);

  let release = () => {};
  hold = new Promise((resolve) => {
    release = resolve;
  });
  await click("retry");
  await click("retry");
  expect(retried).toEqual([false, true, true, true, false]);
  expect(resends).toEqual(["form", "form", "form"]);
  hold = null;
  release();
  await flush();

  await click("plain");
  await flush();
  await click("retry");
  await flush();
  expect(retried).toEqual([false, true, true, true, false, true]);
  expect(received.at(-1)).toEqual({ _action: "remove" });
  expect(resends).toEqual(["form", "form", "form"]);
});
