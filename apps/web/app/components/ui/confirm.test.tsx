// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { Button } from "./button";
import { Confirm } from "./confirm";
import { pressImeEscape, waitPastSamePressWindow } from "./overlay-escape.test-helper";
import { settleOverlayOpenFocus, settleReturnedFocus } from "./overlay-open-focus.test-helper";

/**
 * The idle ⇄ armed state machine end to end: first click arms without
 * confirming, focus lands on cancel (never the destructive control) one
 * deferral after the face mounts, cancel and Escape return to idle with
 * focus back on the trigger one deferral later, the armed face is an
 * alertdialog named by its question (a plain band without one), a move
 * whose destination was taken or whose face left inside the tick is dropped,
 * the armed Escape never reaches outer handlers (the one-layer-per-Escape
 * rule), and the injected type="button" keeps a surrounding Form's implicit
 * Enter submission from skipping the confirmation. A face folded under the
 * confirm pressed inside it hands the focus to the returned trigger — at once
 * or as it comes back within reach — and on to the frame or the page's
 * heading when the trigger leaves; the held Enter's repeats do not press the
 * trigger.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

function mount(node: React.ReactElement): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  rerender(node);
}

function rerender(node: React.ReactElement): void {
  act(() => {
    root.render(<I18nextProvider i18n={jaTestInstance()}>{node}</I18nextProvider>);
  });
}

afterEach(async () => {
  act(() => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
});

const query = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function pressEscapeOn(target: HTMLElement): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
}

describe("Confirm idle and armed states", () => {
  it("arms without confirming on the first click and focuses Cancel one frame later", async () => {
    const onConfirm = vi.fn();
    mount(
      <Confirm trigger={<Button data-testid="start">Delete</Button>} question="Really delete?">
        <Button variant="danger" data-testid="execute" onClick={onConfirm}>
          Confirm deletion
        </Button>
      </Confirm>,
    );
    expect(query("start")?.getAttribute("type")).toBe("button");

    act(() => {
      query("start")?.click();
    });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(query("start")).toBeNull();
    expect(container.textContent).toContain("Really delete?");
    const cancel = container.querySelector<HTMLElement>("[data-confirm-armed] button:last-child");
    expect(cancel?.textContent).toBe("キャンセル");
    // The pressed trigger left the DOM, so focus rests on body until the tick.
    expect(document.activeElement).toBe(document.body);
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancel);
    // The destructive control is rendered but NOT focused.
    expect(query("execute")).not.toBeNull();
  });

  it("uses a named alertdialog with a question and a plain bar otherwise", () => {
    mount(
      <Confirm trigger={<Button data-testid="start">Delete</Button>} question="Really delete?">
        <Button variant="danger">Confirm deletion</Button>
      </Confirm>,
    );
    act(() => {
      query("start")?.click();
    });
    const face = container.querySelector<HTMLElement>("[data-confirm-armed]");
    expect(face?.getAttribute("role")).toBe("alertdialog");
    expect(face?.getAttribute("aria-modal")).toBeNull();
    const labelId = face?.getAttribute("aria-labelledby") ?? "";
    expect(labelId).not.toBe("");
    expect(document.getElementById(labelId)?.textContent).toBe("Really delete?");
    // The question folds anywhere inside the face (D-316): a consumer's
    // sentence carries a typed name, and no consumer wears the class itself.
    const question = document.getElementById(labelId);
    expect(question?.tagName).toBe("P");
    expect(question?.classList.contains("wrap-anywhere")).toBe(true);

    act(() => {
      root.unmount();
    });
    container.remove();
    mount(
      <Confirm trigger={<Button data-testid="start">Register</Button>}>
        <Button>Confirm registration</Button>
      </Confirm>,
    );
    act(() => {
      query("start")?.click();
    });
    const band = container.querySelector<HTMLElement>("[data-confirm-armed]");
    expect(band).not.toBeNull();
    expect(band?.getAttribute("role")).toBeNull();
    expect(band?.getAttribute("aria-labelledby")).toBeNull();
  });

  it("returns to idle on Cancel and restores trigger focus after one frame", async () => {
    mount(
      <Confirm trigger={<Button data-testid="start">Withdraw</Button>}>
        <Button variant="danger">Confirm withdrawal</Button>
      </Confirm>,
    );
    act(() => {
      query("start")?.click();
    });
    await settleOverlayOpenFocus();
    const cancel = container.querySelector<HTMLButtonElement>(
      "[data-confirm-armed] button:last-child",
    );
    expect(document.activeElement).toBe(cancel);
    act(() => {
      cancel?.click();
    });
    expect(container.querySelector("[data-confirm-armed]")).toBeNull();
    expect(query("start")).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(query("start"));
  });

  it("preserves focus moved elsewhere before the next frame", async () => {
    mount(
      <div>
        <input data-testid="field" />
        <Confirm trigger={<Button data-testid="start">Register</Button>}>
          <Button>Confirm registration</Button>
        </Confirm>
      </div>,
    );
    act(() => {
      query("start")?.click();
    });
    const field = query("field");
    act(() => {
      field?.focus();
    });
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(field);
  });

  it("skips both focus moves if disarmed before the next frame", async () => {
    const face = (armed: boolean) => (
      <Confirm trigger={<Button data-testid="start">Delete row</Button>} armed={armed}>
        <Button variant="danger">Confirm</Button>
      </Confirm>
    );
    mount(face(false));
    rerender(face(true));
    expect(container.querySelector("[data-confirm-armed]")).not.toBeNull();
    rerender(face(false));
    expect(container.querySelector("[data-confirm-armed]")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("returns to idle on Escape without propagating to the outer keydown handler", async () => {
    const outerKeydown = vi.fn();
    mount(
      // biome-ignore lint/a11y/noStaticElementInteractions: the wrapper stands in for an enclosing overlay's key handling — the assertion is that it never fires.
      <div onKeyDown={outerKeydown}>
        <Confirm trigger={<Button data-testid="start">revoke</Button>}>
          <Button variant="danger">Confirm revocation</Button>
        </Confirm>
      </div>,
    );
    act(() => {
      query("start")?.click();
    });
    const cancel = container.querySelector<HTMLButtonElement>(
      "[data-confirm-armed] button:last-child",
    );
    expect(cancel).not.toBeNull();
    if (cancel === null) throw new Error("unreachable");
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancel);
    pressEscapeOn(cancel);
    expect(container.querySelector("[data-confirm-armed]")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(query("start"));
    expect(outerKeydown).not.toHaveBeenCalled();
  });

  it("ignores Japanese composition and keyCode 229 Escape in an armed field and disarms on the next", () => {
    mount(
      <Confirm trigger={<Button data-testid="start">Undo</Button>}>
        <input data-testid="reason" />
        <Button variant="danger">Confirm cancellation</Button>
      </Confirm>,
    );
    act(() => {
      query("start")?.click();
    });
    const reason = query("reason");
    if (reason === null) throw new Error("unreachable");
    for (const shape of [{ isComposing: true }, { keyCode: 229 }]) {
      act(() => {
        reason.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
            ...shape,
          }),
        );
      });
      expect(container.querySelector("[data-confirm-armed]")).not.toBeNull();
    }
    pressEscapeOn(reason);
    expect(container.querySelector("[data-confirm-armed]")).toBeNull();
  });

  it.each([
    ["Chrome", "chrome", 27],
    ["Safari", "safari", 27],
    ["Safari(229)", "safari", 229],
  ] as const)(
    "ignores post-composition Escape in an armed field (%s sequence) and disarms on the next",
    async (_name, shape, code) => {
      mount(
        <Confirm trigger={<Button data-testid="start">Undo</Button>}>
          <input data-testid="reason" defaultValue="Test" />
          <Button variant="danger">Confirm cancellation</Button>
        </Confirm>,
      );
      act(() => {
        query("start")?.click();
      });
      const reason = query("reason") as HTMLInputElement | null;
      if (reason === null) throw new Error("unreachable");
      act(() => reason.focus());

      await pressImeEscape(shape, { code });
      expect(container.querySelector("[data-confirm-armed]")).not.toBeNull();
      expect(reason.value).toBe("Test");

      await waitPastSamePressWindow();
      pressEscapeOn(reason);
      expect(container.querySelector("[data-confirm-armed]")).toBeNull();
    },
  );

  it("ignores Escape with focus outside the armed view", () => {
    mount(
      <div>
        <button type="button" data-testid="elsewhere">
          Elsewhere
        </button>
        <Confirm trigger={<Button data-testid="start">Decline</Button>}>
          <Button variant="danger">Confirm decline</Button>
        </Confirm>
      </div>,
    );
    act(() => {
      query("start")?.click();
    });
    const elsewhere = query("elsewhere");
    if (elsewhere === null) throw new Error("unreachable");
    act(() => {
      elsewhere.focus();
    });
    pressEscapeOn(elsewhere);
    // Escape belongs to whatever owns focus out there; the armed face stays.
    expect(container.querySelector("[data-confirm-armed]")).not.toBeNull();
  });

  it("uses type=button to avoid implicit form submission on Enter", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    mount(
      <form onSubmit={onSubmit}>
        <input defaultValue="draft" />
        {/* biome-ignore lint/a11y/useButtonType: the missing type IS the fixture — Slot must inject type="button" into exactly this shape. */}
        <Confirm trigger={<button data-testid="start">Continue to confirmation</button>}>
          <Button type="submit" variant="danger">
            Confirm sending
          </Button>
        </Confirm>
      </form>,
    );
    // The consumer passed a bare <button> (normally implicit type=submit);
    // Slot injected type="button", so clicking it must only arm.
    expect(query("start")?.getAttribute("type")).toBe("button");
    act(() => {
      query("start")?.click();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector("[data-confirm-armed]")).not.toBeNull();
  });

  it("leaves arming to the owner without injecting type=button when triggerArms=false", () => {
    const onArmedChange = vi.fn();
    mount(
      <Confirm
        triggerArms={false}
        armed={false}
        onArmedChange={onArmedChange}
        trigger={
          <select data-testid="start" defaultValue="member">
            <option value="member">Member</option>
            <option value="evaluator">Evaluator</option>
          </select>
        }
      >
        <Button type="submit">Change</Button>
      </Confirm>,
    );
    // The trigger keeps its own element: no injected type, no arming click.
    expect(query("start")?.getAttribute("type")).toBeNull();
    act(() => {
      query("start")?.click();
    });
    expect(onArmedChange).not.toHaveBeenCalled();
    expect(container.querySelector("[data-confirm-armed]")).toBeNull();
    expect(query("start")).not.toBeNull();
  });

  it("follows controlled single-confirmation state and outlines the danger variant", () => {
    const onArmedChange = vi.fn();
    mount(
      <Confirm
        trigger={<Button data-testid="start">Delete row</Button>}
        variant="danger"
        armed={true}
        onArmedChange={onArmedChange}
      >
        <Button variant="danger">Confirm</Button>
      </Confirm>,
    );
    const armedFace = container.querySelector("[data-confirm-armed]");
    expect(armedFace).not.toBeNull();
    expect(armedFace?.className).toContain("border-error-text");
    // Mounting already armed must NOT steal page focus (no transition).
    expect(document.activeElement).toBe(document.body);

    const cancel = container.querySelector<HTMLButtonElement>(
      "[data-confirm-armed] button:last-child",
    );
    act(() => {
      cancel?.click();
    });
    // Controlled: the face stays until the owner flips the prop.
    expect(onArmedChange).toHaveBeenCalledWith(false);
    expect(container.querySelector("[data-confirm-armed]")).not.toBeNull();
  });
});

describe("Confirm collapse after activating the confirmation action", () => {
  type Scene = { armed: boolean; disabled?: boolean; gone?: boolean; framed?: boolean };
  const scene = ({ armed, disabled = false, gone = false, framed = true }: Scene) => {
    const question = gone ? null : (
      <Confirm armed={armed} trigger={<Button data-testid="start" disabled={disabled} />}>
        <Button data-testid="confirm">Confirm</Button>
      </Confirm>
    );
    return (
      <main>
        <h1 tabIndex={-1} data-testid="heading">
          Page
        </h1>
        <input data-testid="field" />
        {framed ? (
          <section tabIndex={-1} data-list-frame="" data-testid="frame">
            {question}
          </section>
        ) : (
          <div>{question}</div>
        )}
      </main>
    );
  };
  /** The face is open with focus on its confirm, then the host folds it. */
  async function foldUnderTheConfirm(after: Scene): Promise<void> {
    mount(scene({ ...after, armed: true, disabled: false, gone: false }));
    act(() => {
      query("confirm")?.focus();
    });
    rerender(scene(after));
    expect(document.activeElement).toBe(document.body);
    await settleReturnedFocus();
  }

  it("focuses the restored trigger one frame later", async () => {
    await foldUnderTheConfirm({ armed: false });
    expect(document.activeElement).toBe(query("start"));
  });

  it("preserves user focus set during the frame", async () => {
    mount(scene({ armed: true }));
    act(() => {
      query("confirm")?.focus();
    });
    rerender(scene({ armed: false }));
    act(() => {
      query("field")?.focus();
    });
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("field"));
  });

  it("does not move focus when collapsing with focus outside the question", async () => {
    mount(scene({ armed: true }));
    act(() => {
      query("field")?.focus();
    });
    rerender(scene({ armed: false }));
    act(() => {
      query("field")?.blur();
    });
    await settleReturnedFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("focuses the trigger once enabled unless the user moved focus while waiting", async () => {
    await foldUnderTheConfirm({ armed: false, disabled: true });
    expect(document.activeElement).toBe(document.body);
    rerender(scene({ armed: false }));
    await act(async () => {});
    expect(document.activeElement).toBe(query("start"));
    act(() => {
      root.unmount();
    });
    container.remove();

    await foldUnderTheConfirm({ armed: false, disabled: true });
    act(() => {
      query("field")?.focus();
      query("field")?.blur();
    });
    rerender(scene({ armed: false }));
    await act(async () => {});
    expect(document.activeElement).toBe(document.body);
  });

  it("restores focus without scrolling to the reenabled trigger", async () => {
    await foldUnderTheConfirm({ armed: false, disabled: true });
    const start = query("start");
    if (start === null) throw new Error("trigger missing");
    const focus = vi.spyOn(start, "focus");
    rerender(scene({ armed: false }));
    await act(async () => {});
    expect(document.activeElement).toBe(start);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("focuses the original region if the trigger disappears while disabled", async () => {
    await foldUnderTheConfirm({ armed: false, disabled: true });
    rerender(scene({ armed: false, gone: true }));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("frame"));
  });

  it("focuses the region or fallback page heading when the focused trigger disappears", async () => {
    await foldUnderTheConfirm({ armed: false });
    rerender(scene({ armed: false, gone: true }));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("frame"));
    act(() => {
      root.unmount();
    });
    container.remove();
    await settleReturnedFocus();

    await foldUnderTheConfirm({ armed: false, framed: false });
    expect(document.activeElement).toBe(query("start"));
    rerender(scene({ armed: false, gone: true, framed: false }));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("heading"));
  });

  /** The returned trigger closes for its own send; the browser's loss of focus is made by hand (jsdom takes none). */
  async function shutTheReturnedTrigger(framed: boolean): Promise<void> {
    await foldUnderTheConfirm({ armed: false, framed });
    expect(document.activeElement).toBe(query("start"));
    act(() => {
      query("start")?.blur();
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          {scene({ armed: false, disabled: true, framed })}
        </I18nextProvider>,
      );
    });
    await act(async () => {});
    expect(document.activeElement).toBe(document.body);
  }

  it("focuses the region or page heading when the previously focused trigger disappears after being disabled", async () => {
    await shutTheReturnedTrigger(true);
    rerender(scene({ armed: false, gone: true }));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("frame"));
    act(() => {
      root.unmount();
    });
    container.remove();
    await settleReturnedFocus();

    await shutTheReturnedTrigger(false);
    rerender(scene({ armed: false, gone: true, framed: false }));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("heading"));
  });

  it("returns focus to a previously focused trigger on reenabling", async () => {
    await shutTheReturnedTrigger(true);
    rerender(scene({ armed: false }));
    await act(async () => {});
    expect(document.activeElement).toBe(query("start"));
  });

  it("focuses the region even when the trigger leaves before the next frame", async () => {
    mount(scene({ armed: true }));
    act(() => {
      query("confirm")?.focus();
    });
    rerender(scene({ armed: false }));
    rerender(scene({ armed: false, gone: true }));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("frame"));
  });

  it("prevents held Enter from reactivating the restored trigger until keyup", async () => {
    await foldUnderTheConfirm({ armed: false });
    const press = (repeat: boolean): boolean => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        repeat,
        bubbles: true,
        cancelable: true,
      });
      query("start")?.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press(true)).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    expect(press(true)).toBe(false);
  });

  it("ignores repeated opening Enter on Cancel until keyup without filtering initially open confirmations", async () => {
    const repeatReaches = (on: Element | null): boolean => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        repeat: true,
        bubbles: true,
        cancelable: true,
      });
      on?.dispatchEvent(event);
      return !event.defaultPrevented;
    };
    const enterComesUp = () =>
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    const cancel = () => container.querySelector("[data-confirm-cancel]");

    enterComesUp();
    mount(scene({ armed: true }));
    await settleReturnedFocus();
    expect(repeatReaches(cancel())).toBe(true);

    rerender(scene({ armed: false }));
    await settleReturnedFocus();
    enterComesUp();
    rerender(scene({ armed: true }));
    // Before the landing the trigger's place still holds the press.
    expect(repeatReaches(document.body)).toBe(false);
    await settleReturnedFocus();
    expect(document.activeElement).toBe(cancel());
    expect(repeatReaches(cancel())).toBe(false);
    expect(cancel()).not.toBeNull();
    enterComesUp();
    expect(repeatReaches(cancel())).toBe(true);
  });

  it("focuses Cancel instead of the region when reopening with the restored trigger", async () => {
    await foldUnderTheConfirm({ armed: false });
    expect(document.activeElement).toBe(query("start"));
    rerender(scene({ armed: true }));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(container.querySelector("[data-confirm-cancel]"));
  });

  it("focuses Cancel in a newly opened confirmation or its trigger if canceled before the next frame", async () => {
    const rows = (armedRow: "a" | "b" | "none") => (
      <div>
        <Confirm armed={armedRow === "a"} trigger={<Button data-testid="start-a">A</Button>}>
          <Button data-testid="confirm-a">Confirm</Button>
        </Confirm>
        <Confirm armed={armedRow === "b"} trigger={<Button data-testid="start-b">B</Button>}>
          <Button data-testid="confirm-b">Confirm</Button>
        </Confirm>
      </div>
    );
    mount(rows("a"));
    act(() => {
      query("confirm-a")?.focus();
    });
    // A press that moved no focus (a browser that leaves it where it was).
    rerender(rows("b"));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(container.querySelector("[data-confirm-cancel]"));

    rerender(rows("none"));
    await settleReturnedFocus();
    rerender(rows("a"));
    act(() => {
      query("confirm-a")?.focus();
    });
    rerender(rows("b"));
    // The beat's frame has passed when the cancel is pressed; its task has not.
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    act(() => {
      container.querySelector<HTMLButtonElement>("[data-confirm-cancel]")?.click();
    });
    rerender(rows("none"));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(query("start-b"));
  });
});
