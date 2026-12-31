import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { expect } from "vitest";
import { localeTestInstance } from "../../i18n/test-instance";
import { settleOverlayOpenFocus } from "./overlay-open-focus.test-helper";

/** What a face under test is handed: a controlled open and the consumer's close hand. */
export type FaceUnderTestProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
};

export type TriggerlessPage = {
  byTestId: (id: string) => HTMLElement;
  /** Focus the door, press it, and wait until the face holds focus. */
  openFrom: (doorId: string) => Promise<void>;
  /** Escape, WITHOUT spending the task in which Radix calls the close hand. */
  pressEscape: () => void;
  /** Spend that task. */
  settleCloseFocus: () => Promise<void>;
  unmount: () => void;
};

/**
 * A page with two doors that are NOT Radix triggers (`door-a`, `door-b`), a
 * bystander button (`elsewhere`) and one controlled face.
 *
 * `openFrom` waits for the face to take focus before returning: jsdom's
 * `click()` leaves focus where it was, so a test that closes before the
 * opening focus has landed finds focus still on the door and stays green
 * with the return broken.
 */
export function mountTriggerlessPage(
  face: (props: FaceUnderTestProps) => ReactNode,
  options: {
    onCloseAutoFocus?: (event: Event) => void;
    around?: (page: ReactNode) => ReactNode;
  } = {},
): TriggerlessPage {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  function Page() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" data-testid="door-a" onClick={() => setOpen(true)}>
          A
        </button>
        <button type="button" data-testid="door-b" onClick={() => setOpen(true)}>
          B
        </button>
        <button type="button" data-testid="elsewhere">
          C
        </button>
        {face({ open, onOpenChange: setOpen, onCloseAutoFocus: options.onCloseAutoFocus })}
      </>
    );
  }
  const page = <Page />;
  act(() => {
    root.render(
      <I18nextProvider i18n={localeTestInstance("ja")}>
        {options.around === undefined ? page : options.around(page)}
      </I18nextProvider>,
    );
  });
  const byTestId = (id: string): HTMLElement => {
    const found = document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (found === null) throw new Error(`${id} missing`);
    return found;
  };
  return {
    byTestId,
    openFrom: async (doorId) => {
      const door = byTestId(doorId);
      act(() => {
        door.focus();
        door.click();
      });
      await settleOverlayOpenFocus();
      const dialogs = document.body.querySelectorAll('[role="dialog"][data-state="open"]');
      const newest = dialogs[dialogs.length - 1];
      expect(newest?.contains(document.activeElement)).toBe(true);
    },
    pressEscape: () => {
      act(() => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    },
    settleCloseFocus: async () => {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    },
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}
