// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import { clearLastSend, guardTransport } from "../lib/transport-failure";
import { useSendFailed } from "../lib/use-send-failed";
import { entryFormFrame, returnToEntryFormDoor } from "./entry-form-door";
import {
  EntryFormShell,
  IntentFailureBanner,
  isConflictFailure,
  useEntryAddress,
  useEntryDeletion,
  useProfileIntent,
} from "./profile-entry-form";
import { SendFailedBanner } from "./ui/send-failed-banner";
import { ProfileDirtyBoundary, useProfileScopeState } from "./profile-dirty-state";
import { Toaster } from "./ui/toast";
import { readBeforeOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

/**
 * The client half of value-addressed deletion: same-section requests queue
 * behind one fetcher (an in-flight POST is never aborted), each completion
 * dispatches the next with the fresh version and raises its own undo toast, a
 * noop success stays silent, hides are value-addressed and survive until the
 * revalidation that reflects them, and a conflict-marked failure triggers an
 * explicit loader revalidation (React Router skips it on 4xx).
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type Entry = { name: string; position: string };

let container: HTMLElement;
let root: Root;
let serverEntries: Entry[];
let serverVersion: number;
let loaderCallCount: number;
/** Every action invocation parks here until the test resolves it. */
let pending: Array<{
  form: Record<string, unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}>;

function DeletionProbe() {
  const { entries, version } = useLoaderData() as { entries: Entry[]; version: number };
  const deletion = useEntryDeletion("work", entries);
  // The page's Banner for other hands: a delete says its cut-off in its own
  // toast, so this must stay silent for it (one voice, D-248).
  const pageSaid = useSendFailed(undefined) !== null;
  return (
    <div>
      {pageSaid ? <SendFailedBanner data-testid="page-send-failed" /> : null}
      {entries.map((entry, index) =>
        deletion.isHidden(index) ? null : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the harness mirrors the real section's positional addressing — that is what it exercises.
          <div key={index} data-testid={`row-${index}`}>
            <span>{entry.position}</span>
            <button
              type="button"
              data-testid={`remove-${index}`}
              onClick={() =>
                deletion.requestDelete({ index, entry, label: entry.position, version })
              }
            >
              Delete
            </button>
          </div>
        ),
      )}
    </div>
  );
}

function IntentProbe() {
  const { version } = useLoaderData() as { version: number };
  const intent = useProfileIntent({});
  return (
    <div>
      <span data-testid="version">{version}</span>
      {intent.failure !== null && "error" in intent.failure ? (
        <span data-testid="failure">{intent.failure.error}</span>
      ) : null}
      <button
        type="button"
        data-testid="save"
        onClick={() => intent.submit({ _action: "update-basics" })}
      >
        Save
      </button>
    </div>
  );
}

/** One entry form's save, as the section's forms send it: the first entry, or a new one. */
function AddressProbe({ adds }: { adds: boolean }) {
  const { entries, version } = useLoaderData() as { entries: Entry[]; version: number };
  const address = useEntryAddress(adds ? null : entries[0], entries.length);
  const intent = useProfileIntent({
    onFailure: (failure) => {
      if (isConflictFailure(failure)) address.onConflict();
    },
  });
  return (
    <div>
      <span data-testid="version">{version}</span>
      <button
        type="button"
        data-testid="save"
        onClick={() => intent.submit({ _action: "upsert-entry", ...address.fields() })}
      >
        Save
      </button>
    </div>
  );
}

/** The page's Banner for other hands (`profile.tsx`'s shape), beside one intent with or without a seat. */
function SeatProbe({ seated }: { seated: boolean }) {
  const intent = useProfileIntent({});
  const pageSaid = useSendFailed(undefined) !== null;
  return (
    <div>
      {seated ? <IntentFailureBanner failure={intent.failure} testId="probe" /> : null}
      <button
        type="button"
        data-testid="save"
        onClick={() => intent.submit({ _action: "update-basics" })}
      >
        Save
      </button>
      {pageSaid ? <SendFailedBanner data-testid="page-send-failed" /> : null}
    </div>
  );
}

function ScopedIntentProbe() {
  const first = useProfileIntent({ scope: "first" });
  const second = useProfileIntent({ scope: "second" });
  return (
    <>
      <div data-profile-dirty-scope="first">
        <input data-testid="first-input" />
        <button
          type="button"
          data-testid="first-save"
          onClick={() => first.submit({ scope: "first" })}
        >
          Save
        </button>
      </div>
      <div data-profile-dirty-scope="second">
        <input data-testid="second-input" />
        <button
          type="button"
          data-testid="second-save"
          onClick={() => second.submit({ scope: "second" })}
        >
          Save
        </button>
      </div>
      <ScopeStateProbe scope="first" />
      <ScopeStateProbe scope="second" />
    </>
  );
}

function ScopeStateProbe({ scope }: { scope: string }) {
  const state = useProfileScopeState(scope);
  return <span data-testid={`${scope}-state`}>{state}</span>;
}

async function mount(children: React.ReactNode, entries: Entry[]): Promise<void> {
  serverEntries = entries;
  serverVersion = 1;
  loaderCallCount = 0;
  pending = [];
  const router = createMemoryRouter(
    [
      {
        path: "/profile",
        loader: () => {
          loaderCallCount += 1;
          // A fresh array per read, as a real loader serializes one.
          return { entries: [...serverEntries], version: serverVersion };
        },
        action: async ({ request }) => {
          const form = Object.fromEntries((await request.formData()).entries());
          // The route's `clientAction` seat: `guardTransport` passes a settled
          // answer through untouched and answers a dropped line (`reject`)
          // as `TransportFailed`, the way `/profile` does.
          return await guardTransport(
            () => new Promise((resolve, reject) => pending.push({ form, resolve, reject })),
          );
        },
        HydrateFallback: () => null,
        element: (
          <>
            <ProfileDirtyBoundary>{children}</ProfileDirtyBoundary>
            <Toaster />
          </>
        ),
      },
    ],
    { initialEntries: ["/profile"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  // The initial loader resolves asynchronously; settle before interacting.
  await flush();
}

afterEach(() => {
  // The last cut-off send is module-level too (`guardTransport`): forget it.
  clearLastSend();
  // The toast store is module-level: close every live toast so entries never
  // leak into the next test's Toaster.
  act(() => {
    for (const button of Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-testid='toast'] button"),
    )) {
      if (button.dataset.testid !== "toast-action") button.click();
    }
  });
  act(() => {
    root.unmount();
  });
  container.remove();
});

/** Let the router process a resolved action/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(testId: string): void {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
  if (button === null) throw new Error(`${testId} not rendered`);
  button.click();
}

function edit(testId: string, value: string): void {
  const input = container.querySelector<HTMLInputElement>(`[data-testid='${testId}']`);
  if (input === null) throw new Error(`${testId} not rendered`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }),
  );
}

function rowVisible(index: number): boolean {
  return container.querySelector(`[data-testid='row-${index}']`) !== null;
}

function deleteToasts(): number {
  return Array.from(container.querySelectorAll("[data-testid='toast']")).filter((node) =>
    (node.textContent ?? "").includes("削除しました"),
  ).length;
}

const W0: Entry = { name: "Company A", position: "One" };
const W1: Entry = { name: "Company B", position: "Two" };

describe("useEntryDeletion sequential queue and hiding by value", () => {
  it("queues repeated clicks without canceling the active POST and sends each fresh version with stacked undo toasts", async () => {
    await mount(<DeletionProbe />, [W0, W1]);
    await act(async () => click("remove-0"));
    // Optimistic hide lands immediately; the POST is parked at the server.
    expect(rowVisible(0)).toBe(false);
    expect(pending).toHaveLength(1);

    await act(async () => click("remove-1"));
    // The second request queues — nothing new reaches the server, no abort.
    expect(rowVisible(1)).toBe(false);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toMatchObject({
      _action: "delete-entry",
      section: "work",
      index: "0",
      expectedVersion: "1",
    });

    // First delete lands: the server array shrinks and version advances.
    serverEntries = [W1];
    serverVersion = 2;
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    // The queued delete dispatched with the RETURNED version (no rebase needed).
    expect(pending).toHaveLength(2);
    expect(pending[1]?.form).toMatchObject({
      _action: "delete-entry",
      index: "1",
      expectedVersion: "2",
    });
    expect(deleteToasts()).toBe(1);

    serverEntries = [];
    serverVersion = 3;
    await act(async () => pending[1]?.resolve({ ok: true, version: 3 }));
    await flush();
    // Both undo toasts stack; both rows stay gone through revalidation.
    expect(deleteToasts()).toBe(2);
    expect(rowVisible(0)).toBe(false);
    expect(rowVisible(1)).toBe(false);
    expect(container.querySelector("[data-testid='toast'][data-variant='error']")).toBeNull();
  });

  it("silently removes an already absent row through revalidation without a toast", async () => {
    await mount(<DeletionProbe />, [W0]);
    await act(async () => click("remove-0"));
    expect(rowVisible(0)).toBe(false);
    // Another tab already deleted the entry: version unchanged, nothing written.
    serverEntries = [];
    await act(async () => pending[0]?.resolve({ ok: true, version: 1, noop: true }));
    await flush();
    expect(deleteToasts()).toBe(0);
    expect(container.querySelector("[data-testid='toast']")).toBeNull();
    expect(rowVisible(0)).toBe(false);
  });

  it("immediately restores pending rows, drops the queue and shows one error toast on failure", async () => {
    await mount(<DeletionProbe />, [W0, W1]);
    await act(async () => click("remove-0"));
    await act(async () => click("remove-1"));
    expect(pending).toHaveLength(1);
    await act(async () => pending[0]?.resolve(data({ error: "Save failed" }, { status: 400 })));
    await flush();
    // Both rows reappear honestly; the queued request is never replayed.
    expect(rowVisible(0)).toBe(true);
    expect(rowVisible(1)).toBe(true);
    expect(pending).toHaveLength(1);
    const errorToast = container.querySelector("[data-testid='toast'][data-variant='error']");
    expect(errorToast?.textContent).toContain("Save failed");
    expect(deleteToasts()).toBe(0);
    expect(container.querySelector("[data-testid='profile-save-state']")).toBeNull();
  });
});

describe("useEntryDeletion network loss before a decision", () => {
  const cutOff = new TypeError("Failed to fetch");
  const errorToastText = (): string =>
    Array.from(container.querySelectorAll("[data-testid='toast'][data-variant='error']"))
      .map((node) => node.textContent ?? "")
      .join(" | ");

  it("restores hidden rows, clears the queue and shows one send error after disconnect while allowing the next deletion", async () => {
    await mount(<DeletionProbe />, [W0, W1]);
    await act(async () => click("remove-0"));
    await act(async () => click("remove-1"));
    expect(pending).toHaveLength(1);
    await act(async () => pending[0]?.reject(cutOff));
    await flush();

    // Both rows reappear honestly — the server never received the delete.
    expect(rowVisible(0)).toBe(true);
    expect(rowVisible(1)).toBe(true);
    // The queued delete is not replayed behind a cut-off line.
    expect(pending).toHaveLength(1);
    expect(errorToastText()).toContain(jaCommon.error.sendFailed);
    expect(container.querySelectorAll("[data-testid='toast'][data-variant='error']")).toHaveLength(
      1,
    );
    expect(deleteToasts()).toBe(0);
    // One voice: the toast said it, so the page's Banner leaves it out.
    expect(container.querySelector("[data-testid='page-send-failed']")).toBeNull();

    // The section is not wedged: the pressed hand is the retry.
    await act(async () => click("remove-0"));
    expect(pending).toHaveLength(2);
    expect(pending[1]?.form).toEqual(pending[0]?.form);
    await act(async () => pending[1]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(deleteToasts()).toBe(1);
  });

  it("reports a disconnected undo request with a send error toast", async () => {
    await mount(<DeletionProbe />, [W0, W1]);
    await act(async () => click("remove-0"));
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    const undoButton =
      container.querySelector<HTMLButtonElement>("[data-testid='toast-action']") ?? undefined;
    if (undoButton === undefined) throw new Error("undo action missing");
    await act(async () => undoButton.click());
    expect(pending).toHaveLength(2);
    expect(pending[1]?.form).toMatchObject({ _action: "upsert-entry", insert: "1" });
    await act(async () => pending[1]?.reject(cutOff));
    await flush();
    expect(errorToastText()).toContain(jaCommon.error.sendFailed);
  });
});

describe("useProfileIntent placement of network errors", () => {
  const cutOff = new TypeError("Failed to fetch");
  const voices = () => ({
    seat: container.querySelectorAll("[data-testid='send-failed']").length,
    page: container.querySelectorAll("[data-testid='page-send-failed']").length,
  });

  it("shows one page-level banner for calls without a local error location", async () => {
    await mount(<SeatProbe seated={false} />, []);
    await act(async () => click("save"));
    await act(async () => pending[0]?.reject(cutOff));
    await flush();
    expect(voices()).toEqual({ seat: 0, page: 1 });
  });

  it("uses only the local IntentFailureBanner when available", async () => {
    await mount(<SeatProbe seated />, []);
    await act(async () => click("save"));
    await act(async () => pending[0]?.reject(cutOff));
    await flush();
    expect(voices()).toEqual({ seat: 1, page: 0 });
  });
});

describe("ProfileDirtyBoundary — section keyed revision", () => {
  it("preserves unsaved sections and edits made during a successful save of another section", async () => {
    await mount(<ScopedIntentProbe />, []);
    await act(async () => {
      edit("first-input", "A");
      edit("second-input", "B");
    });
    expect(container.querySelector("[data-testid='first-state']")?.textContent).toBe("dirty");
    expect(container.querySelector("[data-testid='second-state']")?.textContent).toBe("dirty");

    await act(async () => click("second-save"));
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(container.querySelector("[data-testid='first-state']")?.textContent).toBe("dirty");
    expect(container.querySelector("[data-testid='second-state']")?.textContent).toBe("saved");

    await act(async () => click("first-save"));
    await act(async () => edit("first-input", "A2"));
    await act(async () => pending[1]?.resolve({ ok: true, version: 3 }));
    await flush();
    expect(container.querySelector("[data-testid='first-state']")?.textContent).toBe("dirty");
  });
});

describe("useProfileIntent automatic revalidation on conflict", () => {
  it("accepts only the first POST from same-tick submissions", async () => {
    await mount(<IntentProbe />, []);
    await act(async () => {
      click("save");
      click("save");
    });
    expect(pending).toHaveLength(1);
  });

  it("explicitly revalidates the loader on conflict: true and displays the latest version", async () => {
    await mount(<IntentProbe />, []);
    expect(loaderCallCount).toBe(1);
    await act(async () => click("save"));
    // The other writer advanced the document before our save reached it.
    serverVersion = 5;
    await act(async () =>
      pending[0]?.resolve(data({ error: "Updated elsewhere", conflict: true }, { status: 409 })),
    );
    await flush();
    expect(loaderCallCount).toBe(2);
    expect(container.querySelector("[data-testid='version']")?.textContent).toBe("5");
    expect(container.querySelector("[data-testid='failure']")?.textContent).toBe(
      "Updated elsewhere",
    );
  });

  it("preserves default React Router behavior without revalidation for unmarked 4xx failures", async () => {
    await mount(<IntentProbe />, []);
    await act(async () => click("save"));
    await act(async () => pending[0]?.resolve(data({ error: "Rejected" }, { status: 400 })));
    await flush();
    expect(loaderCallCount).toBe(1);
    expect(container.querySelector("[data-testid='failure']")?.textContent).toBe("Rejected");
  });
});

describe("useEntryAddress sends the opened entry by value", () => {
  const acme: Entry = { name: "ACME", position: "Engineer" };
  const conflict = () => data({ error: "Updated elsewhere", conflict: true }, { status: 409 });

  it("sends insert without an opening value from the add form", async () => {
    await mount(<AddressProbe adds={true} />, [acme]);
    await act(async () => click("save"));
    expect(pending[0]?.form).toEqual({ _action: "upsert-entry", insert: "1" });
  });

  it("refreshes the opening value from the same index when rejection leaves the section count unchanged", async () => {
    await mount(<AddressProbe adds={false} />, [acme]);
    await act(async () => click("save"));
    expect(pending[0]?.form.snapshot).toBe(JSON.stringify(acme));
    const editedElsewhere: Entry = { ...acme, position: "Lead" };
    serverEntries = [editedElsewhere];
    serverVersion = 2;
    await act(async () => pending[0]?.resolve(conflict()));
    await flush();
    expect(container.querySelector("[data-testid='version']")?.textContent).toBe("2");
    await act(async () => click("save"));
    expect(pending[1]?.form.snapshot).toBe(JSON.stringify(editedElsewhere));
  });

  it("retries with the original opening value when the count changes", async () => {
    await mount(<AddressProbe adds={false} />, [acme]);
    await act(async () => click("save"));
    serverEntries = [
      { name: "New Company", position: "CTO" },
      { ...acme, position: "Lead" },
    ];
    serverVersion = 2;
    await act(async () => pending[0]?.resolve(conflict()));
    await flush();
    expect(container.querySelector("[data-testid='version']")?.textContent).toBe("2");
    await act(async () => click("save"));
    expect(pending[1]?.form.snapshot).toBe(JSON.stringify(acme));
  });
});

/** The shell around one intent, as the sections' forms use it. */
function ShellProbe() {
  const intent = useProfileIntent({});
  return (
    <EntryFormShell
      testId="probe-form"
      submitLabel="Save"
      busy={intent.busy}
      failure={intent.failure}
      onSubmit={() => intent.submit({ _action: "upsert-entry" })}
      onCancel={() => {}}
    >
      <input data-testid="probe-form-field" />
    </EntryFormShell>
  );
}

describe("edit form submission state", () => {
  it("keeps only Save spinning and focused while fields and Cancel are disabled until completion", async () => {
    await mount(<ShellProbe />, []);
    const submit = container.querySelector<HTMLButtonElement>("[data-testid='probe-form-submit']");
    const cancel = container.querySelector<HTMLButtonElement>("[data-testid='probe-form-cancel']");
    const field = container.querySelector<HTMLInputElement>("[data-testid='probe-form-field']");
    const frame = container.querySelector<HTMLFieldSetElement>("[data-testid='probe-form']");
    if (submit === null || cancel === null || field === null || frame === null) {
      throw new Error("shell not rendered");
    }
    submit.focus();
    await act(async () => submit.click());
    expect(submit.getAttribute("aria-busy")).toBe("true");
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(submit.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(submit);
    expect(field.matches(":disabled")).toBe(true);
    expect(cancel.disabled).toBe(true);
    expect(frame.disabled).toBe(false);

    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(submit.hasAttribute("aria-busy")).toBe(false);
    expect(submit.hasAttribute("aria-disabled")).toBe(false);
    expect(field.matches(":disabled")).toBe(false);
    expect(cancel.disabled).toBe(false);
    expect(document.activeElement).toBe(submit);
  });
});

describe("restoring the editor trigger on close", () => {
  let page: HTMLElement;

  function door(testId: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.dataset.testid = testId;
    page.appendChild(button);
    return button;
  }

  /** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
  async function beat(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  afterEach(() => {
    page.remove();
    window.history.replaceState(null, "", "/");
  });

  it("moves body focus to the first available trigger on the next frame", async () => {
    page = document.createElement("div");
    document.body.appendChild(page);
    const rowDoor = door("row-edit");
    (document.activeElement as HTMLElement | null)?.blur();
    returnToEntryFormDoor(["draft-edit", "row-edit"]);
    await beat();
    expect(document.activeElement).toBe(rowDoor);
  });

  it("preserves intervening user focus and skips restoration after a pathname change", async () => {
    page = document.createElement("div");
    document.body.appendChild(page);
    door("row-edit");
    const elsewhere = door("elsewhere");
    (document.activeElement as HTMLElement | null)?.blur();
    returnToEntryFormDoor(["row-edit"]);
    elsewhere.focus();
    await beat();
    expect(document.activeElement).toBe(elsewhere);

    elsewhere.blur();
    returnToEntryFormDoor(["row-edit"]);
    window.history.pushState(null, "", "/elsewhere");
    await beat();
    expect(document.activeElement).toBe(document.body);
  });
});

/** A door and the form it opens, as a section holds them: the door is replaced, or stays. */
function OpeningProbe({ doorStays, onEnter }: { doorStays: boolean; onEnter: () => void }) {
  const [open, setOpen] = useState(false);
  const door = (
    <button type="button" data-testid="probe-door" onClick={() => setOpen(true)}>
      Edit
    </button>
  );
  return (
    <div>
      <button type="button" data-testid="probe-elsewhere">
        Other
      </button>
      {doorStays || !open ? door : null}
      {open ? (
        <EntryFormShell
          testId="probe-form"
          submitLabel="Save"
          busy={false}
          failure={null}
          onSubmit={() => {}}
          onCancel={() => setOpen(false)}
        >
          <a href="/elsewhere">Details</a>
          <input type="hidden" />
          <input disabled />
          <input
            data-testid="probe-form-first"
            onKeyDown={(event) => {
              if (event.key === "Enter") onEnter();
            }}
          />
          <select data-testid="probe-form-second" />
        </EntryFormShell>
      ) : null}
    </div>
  );
}

describe("initial edit form focus", () => {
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

  let enters = 0;
  async function open(doorStays: boolean): Promise<void> {
    enters = 0;
    await mount(
      <OpeningProbe
        doorStays={doorStays}
        onEnter={() => {
          enters += 1;
        }}
      />,
      [],
    );
    const door = byTestId("probe-door");
    door.focus();
    await act(async () => door.click());
  }

  /** One Enter event at whatever holds the focus; returns whether its default was left alone. */
  function enter(type: "keydown" | "keyup", repeat = false): boolean {
    const target = document.activeElement ?? document.body;
    return target.dispatchEvent(
      new KeyboardEvent(type, { key: "Enter", repeat, bubbles: true, cancelable: true }),
    );
  }

  it("focuses the first visible enabled field after opening regardless of trigger replacement and skips links", async () => {
    await readBeforeOverlayOpenFocus(
      () => open(false),
      () => expect(document.activeElement).toBe(document.body),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("probe-form-first"));

    await act(async () => root.unmount());
    container.remove();
    await readBeforeOverlayOpenFocus(
      () => open(true),
      () => expect(document.activeElement).toBe(byTestId("probe-door")),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("probe-form-first"));
  });

  it("preserves intervening user focus and skips placement if closed before the next frame", async () => {
    await open(false);
    byTestId("probe-elsewhere").focus();
    await beat();
    expect(document.activeElement).toBe(byTestId("probe-elsewhere"));

    await act(async () => root.unmount());
    container.remove();
    await open(true);
    byTestId("probe-form-second").focus();
    await beat();
    expect(document.activeElement).toBe(byTestId("probe-form-second"));

    await act(async () => root.unmount());
    container.remove();
    await open(false);
    const first = byTestId("probe-form-first");
    let placed = 0;
    first.focus = () => {
      placed += 1;
    };
    await act(async () => byTestId("probe-form-cancel").click());
    // The closed form's own beat places nothing; the probe asks for no return.
    await beat();
    expect(placed).toBe(0);
    expect(document.activeElement).toBe(document.body);
  });

  it("ignores repeats of the opening Enter until keyup and accepts a new Enter", async () => {
    await open(false);
    await beat();
    await act(async () => {
      expect(enter("keydown", true)).toBe(false);
      expect(enter("keydown", true)).toBe(false);
    });
    expect(enters).toBe(0);
    await act(async () => {
      enter("keyup");
      expect(enter("keydown")).toBe(true);
      // A hold that begins on the field is the person's own, and reaches it.
      expect(enter("keydown", true)).toBe(true);
    });
    expect(enters).toBe(2);
  });

  it("ends suppression on body keyup or a new press without affecting repeats outside the form", async () => {
    await open(false);
    // Before the beat: the focus is on `body`, where the key comes up.
    await act(async () => {
      expect(enter("keydown", true)).toBe(true);
      enter("keyup");
    });
    await beat();
    await act(async () => {
      expect(enter("keydown", true)).toBe(true);
    });
    expect(enters).toBe(1);

    await act(async () => root.unmount());
    container.remove();
    await open(false);
    await beat();
    // No key-up seen (a click opened it): the first fresh press ends the hold itself.
    await act(async () => {
      expect(enter("keydown")).toBe(true);
      expect(enter("keydown", true)).toBe(true);
    });
    expect(enters).toBe(2);
  });
});

/**
 * A row that swaps its read face for its editor inside one component that
 * stays, the way the in-page forms outside the profile do: the frame's `ref`
 * is the opening, and the row gives the focus back as the editor closes.
 */
function RowProbe({
  id,
  fields,
  returns = true,
}: {
  id: string;
  fields: boolean;
  /** false: the cancel button closes the form without asking for a return. */
  returns?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid={`row-${id}`}>
      {open ? (
        <div ref={entryFormFrame} data-testid={`row-${id}-form`}>
          <button type="button" disabled data-testid={`row-${id}-send`}>
            Send
          </button>
          <button type="button" aria-disabled="true" data-testid={`row-${id}-held`}>
            Spinning
          </button>
          {fields ? (
            <textarea data-testid={`row-${id}-field`} />
          ) : (
            <input type="checkbox" disabled />
          )}
          <button
            type="button"
            data-testid={`row-${id}-cancel`}
            onClick={() => {
              setOpen(false);
              if (returns)
                returnToEntryFormDoor([`row-${id}-missing`, () => null, `row-${id}-door`]);
            }}
          >
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" data-testid={`row-${id}-door`} onClick={() => setOpen(true)}>
          Edit
        </button>
      )}
    </div>
  );
}

describe("edit forms inside persistent components", () => {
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

  async function press(testId: string): Promise<void> {
    const hand = byTestId(testId);
    hand.focus();
    await act(async () => hand.click());
  }

  it("focuses the first field after mount and restores the first available trigger on close", async () => {
    await mount(<RowProbe id="a" fields />, []);
    await readBeforeOverlayOpenFocus(
      () => press("row-a-door"),
      () => expect(document.activeElement).toBe(document.body),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("row-a-field"));
    await act(async () => byTestId("row-a-cancel").click());
    await beat();
    expect(document.activeElement).toBe(byTestId("row-a-door"));
  });

  it("falls back to the first enabled nonspinning button without usable fields", async () => {
    await mount(<RowProbe id="a" fields={false} />, []);
    await press("row-a-door");
    await beat();
    expect(document.activeElement).toBe(byTestId("row-a-cancel"));
  });

  it("continues focus restoration if a newly mounted form disappears before the next frame", async () => {
    await mount(
      <>
        <RowProbe id="a" fields />
        <RowProbe id="b" fields returns={false} />
      </>,
      [],
    );
    await press("row-a-door");
    await beat();
    await act(async () => byTestId("row-a-cancel").click());
    // A form the person never reached: here and gone inside the beat.
    await act(async () => byTestId("row-b-door").click());
    await act(async () => byTestId("row-b-cancel").click());
    await beat();
    expect(document.activeElement).toBe(byTestId("row-a-door"));
  });

  it("cancels stale restoration on immediate reopening to keep focus in the new form", async () => {
    await mount(
      <>
        <RowProbe id="a" fields />
        <RowProbe id="b" fields />
      </>,
      [],
    );
    await press("row-a-door");
    await beat();
    // Closed and, before its return's beat, the next form opened: the focus
    // is on `body` through both, and only the opened form may place it.
    await act(async () => byTestId("row-a-cancel").click());
    await press("row-b-door");
    const door = byTestId("row-a-door");
    let returned = 0;
    door.focus = () => {
      returned += 1;
    };
    await beat();
    expect(returned).toBe(0);
    expect(document.activeElement).toBe(byTestId("row-b-field"));
  });

  it("treats dialog container focus as unclaimed for contained forms on open and close", async () => {
    await mount(
      <div role="dialog" tabIndex={-1} data-testid="box">
        <RowProbe id="a" fields />
      </div>,
      [],
    );
    await press("row-a-door");
    // Where a dialog's focus trap parks the focus of a hand that left.
    byTestId("box").focus();
    await beat();
    expect(document.activeElement).toBe(byTestId("row-a-field"));
    await act(async () => byTestId("row-a-cancel").click());
    byTestId("box").focus();
    await beat();
    expect(document.activeElement).toBe(byTestId("row-a-door"));
  });

  it("preserves focus on a dialog container outside the form", async () => {
    await mount(
      <>
        <div role="dialog" tabIndex={-1} data-testid="box" />
        <RowProbe id="a" fields />
      </>,
      [],
    );
    await press("row-a-door");
    byTestId("box").focus();
    await beat();
    expect(document.activeElement).toBe(byTestId("box"));
    await act(async () => byTestId("row-a-cancel").click());
    byTestId("box").focus();
    await beat();
    expect(document.activeElement).toBe(byTestId("box"));
  });
});
