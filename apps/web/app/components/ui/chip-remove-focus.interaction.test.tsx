// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { withMountedDom } from "../../testing/ime-interaction-test-utils";
import { Chip } from "./chip";
import { CHIP_SEAT_CLASS, CHIP_SEAT_PROPS, useSeatKeys } from "./chip-remove-focus";

/**
 * Where the focus a chip's remove hand held goes once the chip is gone
 * (`chip-remove-focus.ts`): the row of the chip that follows, the one before
 * when none follows, the list's add field when none is left — and nowhere
 * when a pointer pressed, the hand held no focus or the chip stayed. Every
 * read is of the settled state after the press; the beat the browser paints
 * is the real browser walk's to read.
 */

/** `refuses`: the remove hand takes no chip; “another road” takes the first one instead. */
function List({ initial, refuses = false }: { initial: string[]; refuses?: boolean }) {
  const [values, setValues] = useState(initial);
  const addField = useRef<HTMLInputElement>(null);
  return (
    <div>
      <button type="button" data-testid="elsewhere">
        elsewhere
      </button>
      <button
        type="button"
        data-testid="another-road"
        onClick={() => setValues((kept) => kept.slice(1))}
      >
        another road
      </button>
      {values.length > 0 ? (
        <ul>
          {values.map((value) => (
            <li
              key={value}
              {...CHIP_SEAT_PROPS}
              className={CHIP_SEAT_CLASS}
              data-testid={`seat-${value}`}
            >
              <Chip
                tier={2}
                onRemove={() => {
                  if (!refuses) setValues((kept) => kept.filter((entry) => entry !== value));
                }}
                removeLabel={`Remove ${value}`}
                removeTestId={`remove-${value}`}
                addField={addField}
              >
                {value}
              </Chip>
            </li>
          ))}
        </ul>
      ) : null}
      <input ref={addField} data-testid="add" aria-label="Add" />
    </div>
  );
}

function byTestId(container: HTMLElement, testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

/**
 * A key's press of the hand: the focus is on it, and the click the key makes
 * counts no pointer press (`detail` 0). `pointer` is a mouse's click instead.
 */
async function press(
  container: HTMLElement,
  value: string,
  { focused = true, pointer = false } = {},
) {
  await act(async () => {
    const hand = byTestId(container, `remove-${value}`);
    if (focused) hand.focus();
    hand.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: pointer ? 1 : 0 }),
    );
  });
}

async function mounted(
  initial: string[],
  run: (container: HTMLElement) => Promise<void>,
  { refuses = false } = {},
): Promise<void> {
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <List initial={initial} refuses={refuses} />
    </I18nextProvider>,
    run,
  );
}

/** A key event as the document's capture listeners and the element under the focus hear it. */
function key(type: "keydown" | "keyup", pressed: string, repeat = false): KeyboardEvent {
  const event = new KeyboardEvent(type, { key: pressed, repeat, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event;
}

afterEach(() => {
  vi.restoreAllMocks();
  // End a hold a case left standing: a fresh press of the key releases it.
  key("keydown", "Enter");
});

describe("a chip's remove hand passes on the focus it held", () => {
  it("the first of three: the row of the chip that follows takes it, and is no control", async () => {
    await mounted(["a", "b", "c"], async (container) => {
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      await press(container, "a");

      const seat = byTestId(container, "seat-b");
      expect(container.querySelector('[data-testid="seat-a"]')).toBeNull();
      expect(document.activeElement).toBe(seat);
      // The test's own focus on the hand, then the one landing: the page is not scrolled to it.
      expect(focus).toHaveBeenCalledTimes(2);
      expect(focus.mock.contexts.at(-1)).toBe(seat);
      expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
      expect(seat.getAttribute("tabindex")).toBe("-1");
      expect(seat.className.split(" ")).toContain("outline-none");
      // The next Tab is that chip's own remove hand: the first tabbable thing inside the seat.
      expect(seat.querySelector("button")).toBe(byTestId(container, "remove-b"));
    });
  });

  it("the middle of three: the chip that follows, not the one before", async () => {
    await mounted(["a", "b", "c"], async (container) => {
      await press(container, "b");
      expect(document.activeElement).toBe(byTestId(container, "seat-c"));
    });
  });

  it("the last of three: no chip follows, so the one before takes it", async () => {
    await mounted(["a", "b", "c"], async (container) => {
      await press(container, "c");
      expect(document.activeElement).toBe(byTestId(container, "seat-b"));
    });
  });

  it("the only chip: the named add field takes it, and the key's repeats do not reach the field until the key comes up", async () => {
    await mounted(["a"], async (container) => {
      const field = byTestId(container, "add");
      const heard: boolean[] = [];
      field.addEventListener("keydown", (event) => heard.push(event.repeat));

      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      await press(container, "a");
      expect(container.querySelector("[data-chip-seat]")).toBeNull();
      expect(document.activeElement).toBe(field);
      expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);

      // What reaches the element is the assertion: the repeats are stopped before it.
      const repeated = key("keydown", "Enter", true);
      expect(repeated.defaultPrevented).toBe(true);
      expect(heard).toEqual([]);

      key("keyup", "Enter");
      const fresh = key("keydown", "Enter");
      expect(fresh.defaultPrevented).toBe(false);
      expect(heard).toEqual([false]);
    });
  });

  it("a press that held no focus (nobody holds it: a browser that leaves it on the page at a click) places none", async () => {
    await mounted(["a", "b"], async (container) => {
      // The focus is on the page itself, so only the press's own check keeps the landing away.
      expect(document.activeElement).toBe(document.body);
      const focus = vi.spyOn(HTMLElement.prototype, "focus");

      await press(container, "a", { focused: false });

      expect(container.querySelector('[data-testid="seat-a"]')).toBeNull();
      expect(focus).not.toHaveBeenCalled();
    });
  });

  it("a pointer's press places none, even in a browser that leaves the focus on the button it clicked", async () => {
    await mounted(["a", "b"], async (container) => {
      byTestId(container, "remove-a").focus();
      const focus = vi.spyOn(HTMLElement.prototype, "focus");

      await press(container, "a", { focused: false, pointer: true });

      expect(container.querySelector('[data-testid="seat-a"]')).toBeNull();
      expect(focus).not.toHaveBeenCalled();
    });
  });

  it("a pointer's press of the only chip leaves the add field alone", async () => {
    await mounted(["a"], async (container) => {
      byTestId(container, "remove-a").focus();
      const focus = vi.spyOn(HTMLElement.prototype, "focus");

      await press(container, "a", { focused: false, pointer: true });

      expect(container.querySelector("[data-chip-seat]")).toBeNull();
      expect(focus).not.toHaveBeenCalled();
    });
  });

  it("a chip that stays (the list refused) keeps the focus on its hand, and nothing is placed later", async () => {
    await mounted(
      ["a", "b"],
      async (container) => {
        const hand = byTestId(container, "remove-a");
        hand.focus();
        const focus = vi.spyOn(HTMLElement.prototype, "focus");

        await press(container, "a", { focused: false });

        expect(byTestId(container, "seat-a")).not.toBeNull();
        expect(focus).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(hand);
      },
      { refuses: true },
    );
  });

  it("a refused chip that leaves by another road while its hand still holds the focus passes it on", async () => {
    await mounted(
      ["a", "b"],
      async (container) => {
        await press(container, "a");
        // No time limit: the watch stands until the person does something else.
        await act(async () => byTestId(container, "another-road").click());

        expect(container.querySelector('[data-testid="seat-a"]')).toBeNull();
        expect(document.activeElement).toBe(byTestId(container, "seat-b"));
      },
      { refuses: true },
    );
  });

  it.each([
    [
      // The focus came back to the page by the time the chip leaves: only the watch's end keeps the landing away.
      "a focus moved to another element",
      () => {
        const elsewhere = document.querySelector<HTMLElement>('[data-testid="elsewhere"]');
        elsewhere?.focus();
        elsewhere?.blur();
      },
    ],
    ["a fresh press of a key", () => key("keydown", "a")],
    [
      "a press of a pointer",
      () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })),
    ],
  ])(
    "after a refused press, %s ends the watch: a chip that leaves later places nothing",
    async (_what, act_) => {
      await mounted(
        ["a", "b"],
        async (container) => {
          await press(container, "a");
          await act(async () => {
            act_();
          });
          const focus = vi.spyOn(HTMLElement.prototype, "focus");
          await act(async () => byTestId(container, "another-road").click());

          expect(container.querySelector('[data-testid="seat-a"]')).toBeNull();
          expect(focus).not.toHaveBeenCalled();
        },
        { refuses: true },
      );
    },
  );

  it("a focus the person moved before the chip left is not taken back", async () => {
    function Late() {
      const [values, setValues] = useState(["a", "b"]);
      const addField = useRef<HTMLInputElement>(null);
      return (
        <div>
          <button type="button" data-testid="elsewhere">
            elsewhere
          </button>
          <button type="button" data-testid="answer" onClick={() => setValues(["b"])}>
            answer
          </button>
          <ul>
            {values.map((value) => (
              <li key={value} {...CHIP_SEAT_PROPS} data-testid={`seat-${value}`}>
                <Chip
                  tier={2}
                  onRemove={() => undefined}
                  removeLabel={`Remove ${value}`}
                  removeTestId={`remove-${value}`}
                  addField={addField}
                >
                  {value}
                </Chip>
              </li>
            ))}
          </ul>
          <input ref={addField} />
        </div>
      );
    }
    await withMountedDom(
      <I18nextProvider i18n={jaTestInstance()}>
        <Late />
      </I18nextProvider>,
      async (container) => {
        await press(container, "a");
        const elsewhere = byTestId(container, "elsewhere");
        await act(async () => elsewhere.focus());
        // The chip leaves by another road, after the person moved on.
        await act(async () => byTestId(container, "answer").click());

        expect(container.querySelector('[data-testid="seat-a"]')).toBeNull();
        expect(document.activeElement).toBe(elsewhere);
      },
    );
  });
});

describe("the keys of a list whose entries carry no id", () => {
  it("stay with their rows through a neighbour's removal, a rename in place and a row that comes back", async () => {
    let keys: string[] = [];
    function Rows({ names }: { names: string[] }) {
      keys = useSeatKeys(names);
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    const read = async (names: string[]) => {
      await act(async () => root.render(<Rows names={names} />));
      return keys;
    };

    const [go, rust, zig] = await read(["Go", "Rust", "Zig"]);
    expect(new Set([go, rust, zig]).size).toBe(3);
    expect(await read(["Rust", "Zig"])).toEqual([rust, zig]);
    expect(await read(["Rust", "Zig"])).toEqual([rust, zig]);
    // Renamed in place: the same row, so the same element.
    expect(await read(["Rust lang", "Zig"])).toEqual([rust, zig]);
    const back = await read(["Go", "Rust lang", "Zig"]);
    expect(back.slice(1)).toEqual([rust, zig]);
    expect([go, rust, zig]).not.toContain(back[0]);
    // One name twice still gets two keys.
    expect(new Set(await read(["Go", "Go", "Rust lang", "Zig"])).size).toBe(4);
    await act(async () => root.unmount());
  });
});
