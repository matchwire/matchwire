// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { Button } from "./button";
import { ConfirmPopover } from "./confirm-popover";
import {
  pressEscapeOnFocus,
  pressImeEscape,
  waitPastSamePressWindow,
} from "./overlay-escape.test-helper";
import { settleOverlayOpenFocus, settleReturnedFocus } from "./overlay-open-focus.test-helper";

/**
 * AC7 — the anchored two-step confirmation through the real Radix wiring:
 * the trigger click opens the face without confirming anything; only the
 * consumer's own control confirms; cancel and Escape close and return focus
 * to the trigger; the injected type="button" keeps a surrounding Form's
 * implicit submission from skipping the confirmation; a trigger that leaves
 * the page after a confirming host closed the face hands its focus to the
 * frame it stood in, else to the page's heading. Outside-press
 * dismissal and the SlideOver-layered Escape order are browser behavior
 * asserted in the styleguide e2e (the popover primitive's own split).
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper positions through floating-ui, which observes the anchor with
// ResizeObserver — absent from jsdom, stubbed as inert.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

let container: HTMLElement;
let root: Root;

function mount(node: React.ReactElement): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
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

function trigger(): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>("[data-testid='cp-trigger']");
  if (found === null) throw new Error("trigger not mounted");
  return found;
}

/** The face renders through a portal — query the document, not the container. */
function face(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-confirm-popover]");
}

async function flushFocusReturn(): Promise<void> {
  // The focus return runs in FocusScope's unmount setTimeout — flush it.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A confirming host that closes the face before submitting (controlled open). */
function ControlledHost({ sending = false }: { sending?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <ConfirmPopover
      open={open}
      onOpenChange={setOpen}
      label="Open"
      trigger={
        <Button data-testid="cp-trigger" disabled={sending}>
          Open
        </Button>
      }
    >
      <Button
        data-testid="cp-confirm"
        onClick={() => {
          setOpen(false);
        }}
      >
        Confirm
      </Button>
    </ConfirmPopover>
  );
}

describe("ConfirmPopover two-step confirmation overlay (AC7)", () => {
  it("opens without confirming and allows confirmation only through child buttons", () => {
    const onConfirm = vi.fn();
    mount(
      <ConfirmPopover
        variant="danger"
        label="Decline"
        trigger={<Button data-testid="cp-trigger">Decline</Button>}
      >
        <Button variant="danger" data-testid="cp-confirm" onClick={onConfirm}>
          Confirm decline
        </Button>
      </ConfirmPopover>,
    );
    expect(face()).toBeNull();
    act(() => {
      trigger().focus();
      trigger().click();
    });
    expect(face()).not.toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    // The face is a dialog, and a dialog has a name: the trigger's words.
    expect(face()?.getAttribute("role")).toBe("dialog");
    expect(face()?.getAttribute("aria-label")).toBe("Decline");
    expect(onConfirm).not.toHaveBeenCalled();
    // The danger face wears the §4 destructive border.
    expect(face()?.className).toContain("border-error-text");
    act(() => {
      document.querySelector<HTMLButtonElement>("[data-testid='cp-confirm']")?.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("closes on Cancel and restores trigger focus with common:action.cancel by default", async () => {
    mount(
      <ConfirmPopover label="Open" trigger={<Button data-testid="cp-trigger">Open</Button>}>
        <Button data-testid="cp-confirm">Confirm</Button>
      </ConfirmPopover>,
    );
    act(() => {
      trigger().focus();
      trigger().click();
    });
    const cancel = document.querySelector<HTMLButtonElement>("[data-confirm-popover-cancel]");
    expect(cancel?.textContent).toBe("キャンセル");
    // The opening focus lands one deferral after the face is painted: in the
    // task that opened it the trigger still holds focus (D-245, AC5).
    expect(document.activeElement).toBe(trigger());
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancel);
    // The close commits inside a synchronous act, so the two focus-return
    // timers (the host's and FocusScope's unmount) are queued BEFORE the
    // flush below waits on its own; an async act would commit the close in
    // React's setImmediate and race the 1ms timer.
    act(() => {
      cancel?.click();
    });
    await act(async () => {
      await flushFocusReturn();
    });
    expect(face()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on outside pointer down and restores trigger focus", async () => {
    mount(
      <div>
        <ConfirmPopover label="Open" trigger={<Button data-testid="cp-trigger">Open</Button>}>
          <Button data-testid="cp-confirm">Confirm</Button>
        </ConfirmPopover>
        <button type="button" data-testid="outside">
          Outside
        </button>
      </div>,
    );
    act(() => {
      trigger().focus();
      trigger().click();
    });
    expect(face()).not.toBeNull();
    await act(async () => {
      await flushFocusReturn();
    });
    await act(async () => {
      const outside = document.querySelector<HTMLButtonElement>("[data-testid='outside']");
      outside?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      outside?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushFocusReturn();
    });
    expect(face()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on Escape and restores trigger focus", async () => {
    mount(
      <ConfirmPopover label="Open" trigger={<Button data-testid="cp-trigger">Open</Button>}>
        <Button data-testid="cp-confirm">Confirm</Button>
      </ConfirmPopover>,
    );
    act(() => {
      trigger().focus();
      trigger().click();
    });
    expect(face()).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await flushFocusReturn();
    });
    expect(face()).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });

  it("ignores Escape during Japanese composition or keyCode 229 in the reason field", () => {
    mount(
      <ConfirmPopover label="Decline" trigger={<Button data-testid="cp-trigger">Decline</Button>}>
        <input data-testid="cp-note" />
        <Button data-testid="cp-confirm">Confirm</Button>
      </ConfirmPopover>,
    );
    act(() => {
      trigger().focus();
      trigger().click();
    });
    const note = document.querySelector<HTMLInputElement>("[data-testid='cp-note']");
    if (note === null) throw new Error("note not mounted");
    for (const shape of [{ isComposing: true }, { keyCode: 229 }]) {
      act(() => {
        note.focus();
        note.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
            ...shape,
          }),
        );
      });
      expect(face()).not.toBeNull();
    }
  });

  it.each([
    ["Chrome", "chrome", 27],
    ["Safari", "safari", 27],
    ["Safari(229)", "safari", 229],
  ] as const)(
    "ignores the Escape after Japanese composition in the reason field (%s sequence) and closes on the next",
    async (_name, shape, code) => {
      mount(
        <ConfirmPopover label="Decline" trigger={<Button data-testid="cp-trigger">Decline</Button>}>
          <input data-testid="cp-note" defaultValue="Test" />
          <Button data-testid="cp-confirm">Confirm</Button>
        </ConfirmPopover>,
      );
      act(() => {
        trigger().focus();
        trigger().click();
      });
      const note = document.querySelector<HTMLInputElement>("[data-testid='cp-note']");
      if (note === null) throw new Error("note not mounted");
      act(() => note.focus());

      await pressImeEscape(shape, { code });
      expect(face()).not.toBeNull();
      expect(note.value).toBe("Test");

      await waitPastSamePressWindow();
      pressEscapeOnFocus();
      expect(face()).toBeNull();
    },
  );

  it("uses type=button to avoid implicit form submission on Enter", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    mount(
      <form onSubmit={onSubmit}>
        <ConfirmPopover
          label="Decline"
          // biome-ignore lint/a11y/useButtonType: the missing type IS the fixture — the Trigger must inject type="button" into exactly this shape.
          trigger={<button data-testid="cp-trigger">Decline</button>}
        >
          <Button type="submit" variant="danger" data-testid="cp-confirm">
            Confirm
          </Button>
        </ConfirmPopover>
      </form>,
    );
    expect(trigger().getAttribute("type")).toBe("button");
    act(() => {
      trigger().focus();
      trigger().click();
    });
    // The consumer passed a bare <button> (normally implicit type=submit);
    // the Trigger injected type="button", so clicking it only opened the face.
    expect(onSubmit).not.toHaveBeenCalled();
    expect(face()).not.toBeNull();
  });

  it("closes the controlled overlay before confirmation via onOpenChange(false)", () => {
    mount(<ControlledHost />);
    act(() => {
      trigger().focus();
      trigger().click();
    });
    expect(face()).not.toBeNull();
    act(() => {
      document.querySelector<HTMLButtonElement>("[data-testid='cp-confirm']")?.click();
    });
    // The host closed the face in its confirm handler before submitting.
    expect(face()).toBeNull();
  });

  it("focuses the original region or fallback page heading when the response removes the trigger", async () => {
    function LeavingHost({ framed }: { framed: boolean }) {
      const [gone, setGone] = useState(false);
      const row = gone ? null : <ControlledHost />;
      return (
        <main>
          <h1 tabIndex={-1} data-testid="cp-heading">
            Page
          </h1>
          {framed ? (
            <section tabIndex={-1} data-list-frame="" data-testid="cp-frame">
              {row}
            </section>
          ) : (
            <div>{row}</div>
          )}
          <button type="button" data-testid="cp-answer" onClick={() => setGone(true)}>
            Answer
          </button>
        </main>
      );
    }
    const pressConfirmThenAnswer = async (): Promise<void> => {
      act(() => {
        trigger().focus();
        trigger().click();
      });
      act(() => {
        document.querySelector<HTMLButtonElement>("[data-testid='cp-confirm']")?.click();
      });
      await act(flushFocusReturn);
      expect(document.activeElement).toBe(trigger());
      act(() => {
        // The answer arrives without a press: no focus moves to this button.
        document.querySelector<HTMLButtonElement>("[data-testid='cp-answer']")?.click();
      });
      await act(async () => {});
      await settleOverlayOpenFocus();
    };

    mount(<LeavingHost framed />);
    await pressConfirmThenAnswer();
    expect(document.activeElement).toBe(document.querySelector("[data-testid='cp-frame']"));
    act(() => {
      root.unmount();
    });
    container.remove();
    await settleReturnedFocus();

    mount(<LeavingHost framed={false} />);
    await pressConfirmThenAnswer();
    expect(document.activeElement).toBe(document.querySelector("[data-testid='cp-heading']"));
  });
  it("focuses the region or heading on removal and restores a reenabled trigger after disabling a focused trigger", async () => {
    type Stage = "idle" | "sending" | "gone";
    let setStage: (stage: Stage) => void = () => undefined;
    function SendingHost({ framed }: { framed: boolean }) {
      const [stage, set] = useState<Stage>("idle");
      setStage = set;
      const row = stage === "gone" ? null : <ControlledHost sending={stage === "sending"} />;
      return (
        <main>
          <h1 tabIndex={-1} data-testid="cp-heading">
            Page
          </h1>
          {framed ? (
            <section tabIndex={-1} data-list-frame="" data-testid="cp-frame">
              {row}
            </section>
          ) : (
            <div>{row}</div>
          )}
        </main>
      );
    }
    const confirmThenSend = async (): Promise<void> => {
      act(() => {
        trigger().focus();
        trigger().click();
      });
      act(() => {
        document.querySelector<HTMLButtonElement>("[data-testid='cp-confirm']")?.click();
      });
      await act(flushFocusReturn);
      expect(document.activeElement).toBe(trigger());
      // jsdom takes no focus from an element that closes: the loss is made by
      // hand, and read a microtask later with the trigger already closed.
      act(() => {
        trigger().blur();
        setStage("sending");
      });
      await act(async () => {});
      expect(document.activeElement).toBe(document.body);
    };
    const remount = async (node: React.ReactElement): Promise<void> => {
      act(() => {
        root.unmount();
      });
      container.remove();
      await settleReturnedFocus();
      mount(node);
    };

    mount(<SendingHost framed />);
    await confirmThenSend();
    act(() => setStage("gone"));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(document.querySelector("[data-testid='cp-frame']"));

    await remount(<SendingHost framed={false} />);
    await confirmThenSend();
    act(() => setStage("gone"));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(document.querySelector("[data-testid='cp-heading']"));

    await remount(<SendingHost framed />);
    await confirmThenSend();
    act(() => setStage("idle"));
    await act(async () => {});
    expect(document.activeElement).toBe(trigger());
  });

  it("restores a reenabled trigger or focuses its region even when disabled before focus returned", async () => {
    type Stage = "idle" | "sending" | "gone";
    let setStage: (stage: Stage) => void = () => undefined;
    function EarlySendingHost() {
      const [stage, set] = useState<Stage>("idle");
      const [open, setOpen] = useState(false);
      setStage = set;
      return (
        <section tabIndex={-1} data-list-frame="" data-testid="cp-frame">
          {stage === "gone" ? null : (
            <ConfirmPopover
              open={open}
              onOpenChange={setOpen}
              label="Open"
              trigger={
                <Button data-testid="cp-trigger" disabled={stage === "sending"}>
                  Open
                </Button>
              }
            >
              <Button
                data-testid="cp-confirm"
                onClick={() => {
                  // The send's face commits with the close, before the return.
                  setOpen(false);
                  set("sending");
                }}
              >
                Confirm
              </Button>
            </ConfirmPopover>
          )}
        </section>
      );
    }
    const confirm = async (): Promise<void> => {
      act(() => {
        trigger().focus();
        trigger().click();
      });
      act(() => {
        document.querySelector<HTMLButtonElement>("[data-testid='cp-confirm']")?.focus();
        document.querySelector<HTMLButtonElement>("[data-testid='cp-confirm']")?.click();
      });
      await act(flushFocusReturn);
      expect(document.activeElement).toBe(document.body);
    };

    mount(<EarlySendingHost />);
    await confirm();
    act(() => setStage("gone"));
    await settleReturnedFocus();
    expect(document.activeElement).toBe(document.querySelector("[data-testid='cp-frame']"));
    act(() => {
      root.unmount();
    });
    container.remove();
    await settleReturnedFocus();

    mount(<EarlySendingHost />);
    await confirm();
    act(() => setStage("idle"));
    await act(async () => {});
    expect(document.activeElement).toBe(trigger());
  });

  it("ignores repeated closing Enter on the trigger until the next keypress", async () => {
    const reaches = (repeat: boolean): boolean => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        repeat,
        bubbles: true,
        cancelable: true,
      });
      trigger().dispatchEvent(event);
      return !event.defaultPrevented;
    };
    // The fresh press that confirms or cancels: it ends the hold the opening
    // press left standing, as a real key does before it starts to repeat.
    const pressOn = (selector: string): void => {
      const hand = document.querySelector<HTMLButtonElement>(selector);
      act(() => {
        hand?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        hand?.click();
      });
    };
    // A host that closes the face itself: Radix never calls `onOpenChange`.
    mount(<ControlledHost />);
    act(() => {
      trigger().focus();
      trigger().click();
    });
    pressOn("[data-testid='cp-confirm']");
    await act(flushFocusReturn);
    expect(document.activeElement).toBe(trigger());
    expect(reaches(true)).toBe(false);
    expect(face()).toBeNull();
    expect(reaches(false)).toBe(true);
    expect(reaches(true)).toBe(true);

    // The face's own cancel: the hold stands before the focus is back.
    act(() => {
      trigger().click();
    });
    pressOn("[data-confirm-popover-cancel]");
    expect(reaches(true)).toBe(false);
    await act(flushFocusReturn);
    expect(reaches(true)).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    expect(reaches(true)).toBe(true);
  });
});
