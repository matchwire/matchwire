// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { StarMark } from "./star-mark";
import { toast } from "./toast";

type FetcherFace = { state: "idle" | "submitting" | "loading"; data: unknown };
const standIn = vi.hoisted(() => ({
  face: { state: "idle", data: undefined } as FetcherFace,
  submit: vi.fn(),
  // The loader's own value for the mark, as the re-read hands it to the star.
  record: false,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: (() => ({
      ...standIn.face,
      submit: standIn.submit,
      load: () => undefined,
    })) as unknown as typeof actual.useFetcher,
  };
});

vi.mock("./toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./toast")>();
  return { ...actual, toast: vi.fn() };
});

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "22222222-2222-4222-8222-222222222222";

let container: HTMLDivElement;
let root: Root;
let redraw: (() => void) | null = null;

function Host() {
  const [, setDrawn] = useState(0);
  redraw = () => setDrawn((count) => count + 1);
  return <StarMark jobId={JOB_ID} saved={standIn.record} testId="job-star" />;
}

/** Show the fetcher's next face (and the re-read record, when given) and let the effects run. */
async function show(face: FetcherFace, record?: boolean): Promise<void> {
  standIn.face = face;
  if (record !== undefined) standIn.record = record;
  await act(async () => {
    redraw?.();
  });
}

function star(): HTMLButtonElement {
  const node = container.querySelector<HTMLButtonElement>("[data-testid='job-star']");
  if (node === null) throw new Error("star not mounted");
  return node;
}

/** The verb each send carried, in order. */
function sentKinds(): unknown[] {
  return standIn.submit.mock.calls.map((call) => (call[0] as { kind: string }).kind);
}

async function press(): Promise<void> {
  await act(async () => {
    star().click();
  });
}

beforeEach(async () => {
  standIn.face = { state: "idle", data: undefined };
  standIn.record = false;
  standIn.submit.mockClear();
  vi.mocked(toast).mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Host />
      </I18nextProvider>,
    );
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  redraw = null;
});

describe("allows another star click when a response skips the submitting and reloading states", () => {
  it("accepts another click after moving directly to idle with a response", async () => {
    await press();
    expect(standIn.submit).toHaveBeenCalledTimes(1);
    expect(star().dataset.saved).toBe("true");

    await show({ state: "idle", data: { ok: true, verb: "saved" } });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ title: "気になるに残しました" });
    // The optimistic face folds to the loader's own value.
    expect(star().dataset.saved).toBe("false");

    await press();
    expect(standIn.submit).toHaveBeenCalledTimes(2);
  });

  it("clears optimistic state at idle, toasts once and accepts another click after submission and reload", async () => {
    await press();
    expect(standIn.submit).toHaveBeenCalledTimes(1);

    const answer = { ok: true, verb: "saved" };
    await show({ state: "submitting", data: undefined });
    expect(star().dataset.saved).toBe("true");
    await show({ state: "loading", data: answer });
    expect(star().dataset.saved).toBe("true");
    await show({ state: "idle", data: answer });
    expect(star().dataset.saved).toBe("false");
    expect(toast).toHaveBeenCalledTimes(1);

    // A re-read shows the same answer again: nothing new to tell.
    await show({ state: "loading", data: answer });
    await show({ state: "idle", data: answer });
    expect(toast).toHaveBeenCalledTimes(1);

    await press();
    expect(standIn.submit).toHaveBeenCalledTimes(2);
  });

  it("reverts the display on two clicks in one tick, sends once and persists the final state once settled", async () => {
    await act(async () => {
      star().click();
      star().click();
    });
    expect(sentKinds()).toEqual(["saved"]);
    expect(star().dataset.saved).toBe("false");

    // The send is out; the fetcher still shows the face it had at the press.
    await show({ state: "idle", data: undefined });
    expect(sentKinds()).toEqual(["saved"]);

    // Settled with the first write recorded: the face left is the other state.
    const answer = { ok: true, verb: "saved" };
    await show({ state: "idle", data: answer }, true);
    expect(sentKinds()).toEqual(["saved", "dismissed"]);
    expect(star().dataset.saved).toBe("false");
  });
});

describe("toggles the star immediately during a write and reload but persists only the final state", () => {
  async function pressAndReread(): Promise<{ ok: true; verb: string }> {
    await press();
    const answer = { ok: true as const, verb: "saved" };
    await show({ state: "submitting", data: undefined });
    await show({ state: "loading", data: answer });
    return answer;
  }

  it("updates the label and star during reload without submitting again or disabling the button", async () => {
    await pressAndReread();
    expect(star().dataset.saved).toBe("true");
    expect(star().getAttribute("aria-busy")).toBe("true");

    await press();
    expect(star().dataset.saved).toBe("false");
    expect(star().textContent).toContain("気になる");
    expect(star().disabled).toBe(false);
    expect(standIn.submit).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("writes a single pending change after reload and shows its response toast", async () => {
    const first = await pressAndReread();
    await press();
    await show({ state: "idle", data: first }, true);
    expect(sentKinds()).toEqual(["saved", "dismissed"]);
    expect(star().dataset.saved).toBe("false");

    const second = { ok: true, verb: "dismissed" };
    await show({ state: "loading", data: second });
    await show({ state: "idle", data: second }, false);
    expect(sentKinds()).toEqual(["saved", "dismissed"]);
    expect(star().dataset.saved).toBe("false");
    expect(vi.mocked(toast).mock.calls.map((call) => call[0].title)).toEqual([
      "気になるに残しました",
      "気になるを外しました",
    ]);
    expect(vi.mocked(toast).mock.calls[1]?.[0]).toMatchObject({ dedupeKey: `star-${JOB_ID}` });
  });

  it("skips writing after two clicks during reload restore the stored state", async () => {
    const first = await pressAndReread();
    await press();
    await press();
    expect(star().dataset.saved).toBe("true");
    await show({ state: "idle", data: first }, true);
    expect(sentKinds()).toEqual(["saved"]);
    expect(star().dataset.saved).toBe("true");
  });

  it("shows the first write error once and reconciles the selected state against storage", async () => {
    await press();
    const failure = { error: "Could not save" };
    await show({ state: "loading", data: failure });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ variant: "error" });

    // Pressed back to the unset face, which is what the record still says.
    await press();
    await show({ state: "idle", data: failure }, false);
    expect(sentKinds()).toEqual(["saved"]);
    expect(star().dataset.saved).toBe("false");
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("restores the stored star without retrying after a failure with no new click", async () => {
    await press();
    const failure = { error: "Could not save" };
    await show({ state: "idle", data: failure }, false);
    expect(sentKinds()).toEqual(["saved"]);
    expect(star().dataset.saved).toBe("false");
  });

  it("does not retry a subsequent failure without a new click even after a queued write", async () => {
    const first = await pressAndReread();
    await press();
    await show({ state: "idle", data: first }, true);
    const second = { ok: true, verb: "dismissed" };
    await show({ state: "idle", data: second }, false);
    expect(sentKinds()).toEqual(["saved", "dismissed"]);

    await press();
    await show({ state: "idle", data: { error: "Could not save" } }, false);
    expect(sentKinds()).toEqual(["saved", "dismissed", "saved"]);
    expect(star().dataset.saved).toBe("false");
  });

  it("never sends a discarded click even if undo fails", async () => {
    standIn.record = true;
    await show({ state: "idle", data: undefined });
    await press();
    const answer = { ok: true, verb: "dismissed" };
    await show({ state: "loading", data: answer });
    const undo = vi.mocked(toast).mock.calls[0]?.[0].action?.onClick;
    if (undo === undefined) throw new Error("the dismissed toast carries no undo");

    await press();
    await act(async () => {
      undo();
    });
    await show({ state: "idle", data: { error: "Could not save" } }, false);
    expect(sentKinds()).toEqual(["dismissed", "saved"]);
    expect(star().dataset.saved).toBe("false");
  });

  it("writes immediately on toast undo during another write and discards queued clicks", async () => {
    standIn.record = true;
    await show({ state: "idle", data: undefined });
    await press();
    expect(sentKinds()).toEqual(["dismissed"]);

    const answer = { ok: true, verb: "dismissed" };
    await show({ state: "loading", data: answer });
    const undo = vi.mocked(toast).mock.calls[0]?.[0].action?.onClick;
    if (undo === undefined) throw new Error("the dismissed toast carries no undo");

    // A press held in the same window is overtaken by the undo.
    await press();
    await act(async () => {
      undo();
    });
    expect(sentKinds()).toEqual(["dismissed", "saved"]);
    expect(star().dataset.saved).toBe("true");

    const undone = { ok: true, verb: "saved" };
    await show({ state: "idle", data: undone }, true);
    expect(sentKinds()).toEqual(["dismissed", "saved"]);
    expect(star().dataset.saved).toBe("true");
  });
});
