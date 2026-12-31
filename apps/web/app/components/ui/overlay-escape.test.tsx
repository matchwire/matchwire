// @vitest-environment jsdom
import { normalizeOccupationQuery } from "@matchwire/schema";
import { act, type ReactNode, useState } from "react";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import {
  type FaceUnderTestProps,
  mountTriggerlessPage,
  type TriggerlessPage,
} from "./overlay-close-focus.test-helper";
import {
  closeEveryToast,
  confirmComposition,
  fireToast,
  type ImeEscapeShape,
  pressEscapeOnFocus,
  pressImeEscape,
  toastTitles,
  waitPastSamePressWindow,
  withToaster,
} from "./overlay-escape.test-helper";
import { settleOverlayOpenFocus } from "./overlay-open-focus.test-helper";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { Sheet, SheetContent, SheetTitle } from "./sheet";
import { SlideOver, SlideOverContent, SlideOverTitle } from "./slide-over";
import { TermCombobox, type TermComboboxHit } from "./term-combobox";

/**
 * What the Escape handed from a toast to the face under it must NOT do
 * (`overlay-escape.ts`): close two things with one key, close a face over
 * something that floats on it, or close a face on a key something inside
 * it used. The faces' own files hold the rule itself — one Escape closes
 * the face and the toast stays; the hand is one, so `Dialog` stands for the
 * three here.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper positions through floating-ui, which observes the anchor with
// ResizeObserver — absent from jsdom, stubbed as inert.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

let page: TriggerlessPage | null = null;
afterEach(() => {
  closeEveryToast();
  page?.unmount();
  page = null;
});

const present = (id: string): boolean =>
  document.body.querySelector(`[data-testid="${id}"]`) !== null;

function mountFace(
  body: ReactNode,
  onEscapeKeyDown?: (event: KeyboardEvent) => void,
): TriggerlessPage {
  return mountTriggerlessPage(
    ({ open, onOpenChange }: FaceUnderTestProps) => (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          aria-describedby={undefined}
          data-testid="face"
          onEscapeKeyDown={onEscapeKeyDown}
        >
          <DialogTitle>Settings</DialogTitle>
          <input data-testid="field" />
          {body}
        </DialogContent>
      </Dialog>
    ),
    { around: withToaster },
  );
}

/** Press a control inside the face the way a person does: focus, then the press. */
async function press(id: string): Promise<void> {
  const control = page?.byTestId(id);
  act(() => {
    control?.focus();
    control?.click();
  });
  await settleOverlayOpenFocus();
}

function Floating({ kind }: { kind: "Popover" | "DropdownMenu" }) {
  const [open, setOpen] = useState(false);
  // Opened from a plain button: Radix's menu trigger answers the pointer and
  // the arrow keys, and what is under test is the open face, not its door.
  const door = (
    <button type="button" data-testid="float-door" onClick={() => setOpen(true)}>
      Open
    </button>
  );
  if (kind === "Popover") {
    return (
      <>
        {door}
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button type="button">Reason</button>
          </PopoverTrigger>
          <PopoverContent data-testid="floating">
            <button type="button">A</button>
          </PopoverContent>
        </Popover>
      </>
    );
  }
  return (
    <>
      {door}
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button type="button">Actions</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="floating">
          <DropdownMenuItem>A</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** The avatar crop's shape: a modal opened from a button inside a modal. */
function Inner() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="inner-door" onClick={() => setOpen(true)}>
        Crop
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined} data-testid="inner">
          <DialogTitle>Cropping</DialogTitle>
          <input data-testid="inner-field" />
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * A face holding a term field whose candidate list is open, focus in the
 * field. Returns what the face's consumer was asked about.
 */
async function mountFaceWithOpenCandidateList(): Promise<KeyboardEvent[]> {
  const hit: TermComboboxHit = {
    id: "sre",
    label: "Site reliability engineer",
    matchTexts: ["SRE"],
  };
  const terms = (
    <TermCombobox
      mode="multi"
      searchPath="/api/terms"
      parseHits={(data) => (data as { hits: TermComboboxHit[] }).hits}
      normalizeTerm={normalizeOccupationQuery}
      onPick={() => undefined}
      ariaLabel="Find a term"
      data-testid="term"
    />
  );
  // useFetcher needs a data router: the page and the Toaster ride its one route.
  let Stub: ReturnType<typeof createRoutesStub> | null = null;
  // The face's consumer is not asked about a key the field already used.
  const asked: KeyboardEvent[] = [];
  page = mountTriggerlessPage(
    ({ open, onOpenChange }: FaceUnderTestProps) => (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          aria-describedby={undefined}
          data-testid="face"
          onEscapeKeyDown={(event) => asked.push(event)}
        >
          <DialogTitle>Settings</DialogTitle>
          {terms}
        </DialogContent>
      </Dialog>
    ),
    {
      around: (inner) => {
        Stub ??= createRoutesStub([
          { path: "/", Component: () => withToaster(inner) },
          { path: "/api/terms", loader: () => ({ hits: [hit] }) },
        ]);
        return <Stub initialEntries={["/"]} />;
      },
    },
  );
  await act(async () => {});
  await page.openFrom("door-a");
  const input = page.byTestId("term-input") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    input.focus();
    setter?.call(input, "SRE");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const deadline = Date.now() + 3000;
  while (
    !present("term-listbox") ||
    !page.byTestId("term-listbox").textContent?.includes(hit.label)
  ) {
    if (Date.now() > deadline) throw new Error("term hits never settled");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
  return asked;
}

describe("Escape handed from a toast to the face under it", () => {
  it("a face opened inside a face: one Escape closes the upper one alone, the next the lower", async () => {
    // The lower face's consumer is asked only about the key that reaches it.
    const lowerAsked: KeyboardEvent[] = [];
    page = mountFace(<Inner />, (event) => lowerAsked.push(event));
    await page.openFrom("door-a");
    await press("inner-door");
    expect(page.byTestId("inner").contains(document.activeElement)).toBe(true);
    await fireToast({ title: "Saved." });

    pressEscapeOnFocus();
    expect(present("inner")).toBe(false);
    expect(present("face")).toBe(true);
    expect(lowerAsked).toEqual([]);
    expect(toastTitles()).toEqual(["Saved."]);
    await page.settleCloseFocus();
    expect(document.activeElement).toBe(page.byTestId("inner-door"));

    const second = pressEscapeOnFocus();
    expect(lowerAsked).toEqual([second]);
    expect(present("face")).toBe(false);
    expect(toastTitles()).toEqual(["Saved."]);
  });

  it("focus given up to body (the pressed button was disabled by its send): one Escape closes the face, the toast stays", async () => {
    page = mountFace(null);
    await page.openFrom("door-a");
    await fireToast({ title: "Saved." });
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.activeElement).toBe(document.body);

    pressEscapeOnFocus();
    expect(present("face")).toBe(false);
    expect(toastTitles()).toEqual(["Saved."]);
  });

  it("focus given up to body over two faces: one Escape closes the upper one alone", async () => {
    page = mountFace(<Inner />);
    await page.openFrom("door-a");
    await press("inner-door");
    await fireToast({ title: "Saved." });
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.activeElement).toBe(document.body);

    pressEscapeOnFocus();
    expect(present("inner")).toBe(false);
    expect(present("face")).toBe(true);
    expect(toastTitles()).toEqual(["Saved."]);
  });

  it.each(["Popover", "DropdownMenu"] as const)(
    "a %s opened after the toast closes first and alone; the next Escape closes the face",
    async (kind) => {
      page = mountFace(<Floating kind={kind} />);
      await page.openFrom("door-a");
      await fireToast({ title: "Saved." });
      await press("float-door");
      expect(page.byTestId("floating").contains(document.activeElement)).toBe(true);

      pressEscapeOnFocus();
      expect(present("floating")).toBe(false);
      expect(present("face")).toBe(true);
      expect(toastTitles()).toEqual(["Saved."]);
      await page.settleCloseFocus();
      expect(page.byTestId("face").contains(document.activeElement)).toBe(true);

      pressEscapeOnFocus();
      expect(present("face")).toBe(false);
      expect(toastTitles()).toEqual(["Saved."]);
    },
  );

  it.each(["Popover", "DropdownMenu"] as const)(
    "a %s already open when the toast fires keeps the order it had: the toast goes, nothing else",
    async (kind) => {
      page = mountFace(<Floating kind={kind} />);
      await page.openFrom("door-a");
      await press("float-door");
      expect(page.byTestId("floating").contains(document.activeElement)).toBe(true);
      await fireToast({ title: "Saved." });

      pressEscapeOnFocus();
      expect(toastTitles()).toEqual([]);
      expect(present("floating")).toBe(true);
      expect(present("face")).toBe(true);
    },
  );

  it("a popover that left focus on the face (opened by hover) is not closed with the face: the toast goes, nothing else", async () => {
    function Hovered() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="float-door" onClick={() => setOpen(true)}>
            Open
          </button>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <button type="button">Reason</button>
            </PopoverTrigger>
            <PopoverContent
              data-testid="floating"
              onOpenAutoFocus={(event) => event.preventDefault()}
            >
              Description
            </PopoverContent>
          </Popover>
        </>
      );
    }
    page = mountFace(<Hovered />);
    await page.openFrom("door-a");
    await press("float-door");
    expect(document.activeElement).toBe(page.byTestId("float-door"));
    await fireToast({ title: "Saved." });

    pressEscapeOnFocus();
    expect(toastTitles()).toEqual([]);
    expect(present("floating")).toBe(true);
    expect(present("face")).toBe(true);
  });

  it("an Escape that cancels a composition closes neither the face nor the toast", async () => {
    page = mountFace(null);
    await page.openFrom("door-a");
    await fireToast({ title: "Saved." });

    pressEscapeOnFocus({ isComposing: true });
    expect(present("face")).toBe(true);
    expect(toastTitles()).toEqual(["Saved."]);
    // Safari's shape: after `compositionend`, marked only by the legacy code.
    pressEscapeOnFocus({ keyCode: 229 });
    expect(present("face")).toBe(true);
    expect(toastTitles()).toEqual(["Saved."]);

    pressEscapeOnFocus();
    expect(present("face")).toBe(false);
  });

  it("an Escape something took before the toast heard it closes nothing, and the toast still answers its own close", async () => {
    const take = (event: KeyboardEvent): void => {
      if (event.key === "Escape") event.preventDefault();
    };
    // Registered before the toast's own listener, so it hears the key first.
    document.addEventListener("keydown", take, { capture: true });
    try {
      page = mountFace(null);
      await page.openFrom("door-a");
      await fireToast({ title: "Saved." });

      pressEscapeOnFocus();
      expect(present("face")).toBe(true);
      expect(toastTitles()).toEqual(["Saved."]);

      act(() => page?.byTestId("toast-close").click());
      expect(toastTitles()).toEqual([]);
    } finally {
      document.removeEventListener("keydown", take, { capture: true });
    }
  });

  it("the candidate list of a field inside the face takes the key: the list closes, the face and the toast stay", async () => {
    const asked = await mountFaceWithOpenCandidateList();
    await fireToast({ title: "Saved." });

    pressEscapeOnFocus();
    expect(present("term-listbox")).toBe(false);
    expect(present("face")).toBe(true);
    expect(asked).toEqual([]);
    expect(toastTitles()).toEqual(["Saved."]);
  });
});

/**
 * The same keys with no toast above the face, where Radix's own Escape is
 * the one that closes: a key the input method is using, or one a control
 * inside the face is about to use, is not a close, and the plain Escape
 * closes as it always has.
 */
type FaceBody = (
  props: FaceUnderTestProps,
  onEscapeKeyDown: (event: KeyboardEvent) => void,
) => ReactNode;

const DIALOG_FACE: FaceBody = ({ open, onOpenChange }, onEscapeKeyDown) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      aria-describedby={undefined}
      data-testid="face"
      onEscapeKeyDown={onEscapeKeyDown}
    >
      <DialogTitle>Settings</DialogTitle>
      <input data-testid="field" />
    </DialogContent>
  </Dialog>
);

const FACES: Array<[string, FaceBody]> = [
  ["Dialog", DIALOG_FACE],
  [
    "the wide Dialog",
    ({ open, onOpenChange }, onEscapeKeyDown) => (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          variant="wide"
          aria-describedby={undefined}
          data-testid="face"
          onEscapeKeyDown={onEscapeKeyDown}
        >
          <DialogTitle>Settings</DialogTitle>
          <input data-testid="field" />
        </DialogContent>
      </Dialog>
    ),
  ],
  [
    "Sheet",
    ({ open, onOpenChange }, onEscapeKeyDown) => (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          aria-describedby={undefined}
          data-testid="face"
          onEscapeKeyDown={onEscapeKeyDown}
        >
          <SheetTitle>Menu</SheetTitle>
          <input data-testid="field" />
        </SheetContent>
      </Sheet>
    ),
  ],
  [
    "SlideOver",
    ({ open, onOpenChange }, onEscapeKeyDown) => (
      <SlideOver open={open} onOpenChange={onOpenChange}>
        <SlideOverContent
          aria-describedby={undefined}
          data-testid="face"
          onEscapeKeyDown={onEscapeKeyDown}
        >
          <SlideOverTitle>Candidate details</SlideOverTitle>
          <input data-testid="field" />
        </SlideOverContent>
      </SlideOver>
    ),
  ],
];

describe("Escape with no toast above the face", () => {
  it.each(FACES)(
    "%s: an Escape the input method is using closes nothing and the consumer is not asked; the plain one asks the consumer and closes",
    async (_name, face) => {
      const asked: KeyboardEvent[] = [];
      let hold = false;
      page = mountTriggerlessPage((props) =>
        face(props, (event) => {
          asked.push(event);
          if (hold) event.preventDefault();
        }),
      );
      await page.openFrom("door-a");
      act(() => page?.byTestId("field").focus());

      // Chrome and Firefox: the key arrives during the composition.
      pressEscapeOnFocus({ isComposing: true });
      expect(present("face")).toBe(true);
      // Safari: it can arrive after `compositionend`, marked only by the code.
      pressEscapeOnFocus({ keyCode: 229 });
      expect(present("face")).toBe(true);
      expect(asked).toEqual([]);

      // The consumer still decides a plain Escape: prevented, the face stays.
      hold = true;
      const held = pressEscapeOnFocus();
      expect(present("face")).toBe(true);
      hold = false;
      const plain = pressEscapeOnFocus();
      expect(asked).toEqual([held, plain]);
      expect(present("face")).toBe(false);
    },
  );

  it("a face opened inside a face: a composing Escape closes neither, the plain one the upper alone", async () => {
    page = mountFace(<Inner />);
    await page.openFrom("door-a");
    await press("inner-door");
    act(() => page?.byTestId("inner-field").focus());

    pressEscapeOnFocus({ isComposing: true });
    expect(present("inner")).toBe(true);
    expect(present("face")).toBe(true);

    pressEscapeOnFocus();
    expect(present("inner")).toBe(false);
    expect(present("face")).toBe(true);
  });

  it("the candidate list of a field inside the face takes the key: the list closes, the face stays with focus in the field, and the next Escape closes the face", async () => {
    const asked = await mountFaceWithOpenCandidateList();
    const input = page?.byTestId("term-input");

    pressEscapeOnFocus();
    expect(present("term-listbox")).toBe(false);
    expect(present("face")).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(asked).toEqual([]);

    const second = pressEscapeOnFocus();
    expect(asked).toEqual([second]);
    expect(present("face")).toBe(false);
  });

  it("a Popover over the face: a composing Escape in its field closes neither, the plain one the Popover alone", async () => {
    // The Popover's own consumer is asked about the plain Escape alone.
    const asked: KeyboardEvent[] = [];
    function WithField() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="float-door" onClick={() => setOpen(true)}>
            Open
          </button>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <button type="button">Reason</button>
            </PopoverTrigger>
            <PopoverContent data-testid="floating" onEscapeKeyDown={(event) => asked.push(event)}>
              <input data-testid="reason" />
            </PopoverContent>
          </Popover>
        </>
      );
    }
    page = mountFace(<WithField />);
    await page.openFrom("door-a");
    await press("float-door");
    act(() => page?.byTestId("reason").focus());

    pressEscapeOnFocus({ isComposing: true });
    pressEscapeOnFocus({ keyCode: 229 });
    expect(present("floating")).toBe(true);
    expect(present("face")).toBe(true);
    expect(asked).toEqual([]);

    const plain = pressEscapeOnFocus();
    expect(asked).toEqual([plain]);
    expect(present("floating")).toBe(false);
    expect(present("face")).toBe(true);
  });
});

// A single Escape can generate an unmarked keydown after compositionend.
const REAL_SHAPES: Array<[string, ImeEscapeShape, 27 | 229]> = [
  ["Chrome (229 composing, compositionend, keyup 27, keydown 27)", "chrome", 27],
  ["Safari (compositionend, keydown 27)", "safari", 27],
  ["Safari (compositionend, keydown 229)", "safari", 229],
];

describe("Escape as a real input method sends it", () => {
  /** Mount `face`, focus its field holding confirmed text; returns what its consumer was asked. */
  async function mountFaceWithText(face: FaceBody): Promise<KeyboardEvent[]> {
    const asked: KeyboardEvent[] = [];
    page = mountTriggerlessPage((props) => face(props, (event) => asked.push(event)));
    await page.openFrom("door-a");
    const field = page.byTestId("field") as HTMLInputElement;
    act(() => {
      field.value = "Test";
      field.focus();
    });
    return asked;
  }

  const fieldText = (): string | undefined =>
    (document.body.querySelector("[data-testid='field']") as HTMLInputElement | null)?.value;

  describe.each(FACES)("%s", (_name, face) => {
    it.each(REAL_SHAPES)(
      "%s closes nothing and keeps the confirmed text; the next Escape asks the consumer and closes",
      async (_shape, shape, code) => {
        const asked = await mountFaceWithText(face);

        await pressImeEscape(shape, { code });
        expect(present("face")).toBe(true);
        expect(fieldText()).toBe("Test");
        expect(asked).toEqual([]);

        // A person's next Escape: a beat later, stamped after the end.
        await waitPastSamePressWindow();
        const plain = pressEscapeOnFocus();
        expect(asked).toEqual([plain]);
        expect(present("face")).toBe(false);
      },
    );
  });

  it("stamped after compositionend but heard within the window (a key clock that is not the press time): the face stays", async () => {
    await mountFaceWithText(DIALOG_FACE);

    // The heard times stand still, so a slow runner cannot push the key
    // past the window between the two dispatches.
    const heard = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(heard);
    try {
      await pressImeEscape("safari", { stamp: "delivery" });
    } finally {
      clock.mockRestore();
    }
    expect(present("face")).toBe(true);
    expect(fieldText()).toBe("Test");
  });

  it("heard after the window but stamped with the press time (a resend that comes late): the face stays", async () => {
    await mountFaceWithText(DIALOG_FACE);

    await pressImeEscape("chrome", { lateByMs: 150 });
    expect(present("face")).toBe(true);
    expect(fieldText()).toBe("Test");
  });

  it("stamped and heard after compositionend past the window: the face closes", async () => {
    await mountFaceWithText(DIALOG_FACE);

    await pressImeEscape("safari", { stamp: "delivery", lateByMs: 150 });
    expect(present("face")).toBe(false);
  });

  it("stamped seconds before compositionend (not the same clock) and heard after the window: the face closes", async () => {
    await mountFaceWithText(DIALOG_FACE);

    await pressImeEscape("safari", { stamp: "other-clock", lateByMs: 150 });
    expect(present("face")).toBe(false);
  });

  it("an Escape pressed after a composition was confirmed with Enter, later than the window: the face closes", async () => {
    await mountFaceWithText(DIALOG_FACE);

    confirmComposition();
    await waitPastSamePressWindow();
    pressEscapeOnFocus();
    expect(present("face")).toBe(false);
  });

  it("the reading is spent by the first unmarked key, whichever it is: an Escape right after another key closes", async () => {
    await mountFaceWithText(DIALOG_FACE);

    confirmComposition();
    act(() => {
      page
        ?.byTestId("field")
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "a", keyCode: 65, bubbles: true, cancelable: true }),
        );
    });
    pressEscapeOnFocus();
    expect(present("face")).toBe(false);
  });

  it("the reading is spent once: the Escape right after Chrome's resent one closes", async () => {
    await mountFaceWithText(DIALOG_FACE);

    await pressImeEscape("chrome");
    expect(present("face")).toBe(true);
    pressEscapeOnFocus();
    expect(present("face")).toBe(false);
  });

  it("under a toast: Chrome's resent Escape closes neither the face nor the toast, the next one the face alone", async () => {
    page = mountFace(null);
    await page.openFrom("door-a");
    act(() => page?.byTestId("field").focus());
    await fireToast({ title: "Saved." });

    await pressImeEscape("chrome");
    expect(present("face")).toBe(true);
    expect(toastTitles()).toEqual(["Saved."]);

    pressEscapeOnFocus();
    expect(present("face")).toBe(false);
    expect(toastTitles()).toEqual(["Saved."]);
  });

  it.each(REAL_SHAPES)(
    "a Popover over the face, %s in its field: neither closes, the next Escape the Popover alone",
    async (_shape, shape, code) => {
      const asked: KeyboardEvent[] = [];
      function WithField() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" data-testid="float-door" onClick={() => setOpen(true)}>
              Open
            </button>
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger asChild>
                <button type="button">Reason</button>
              </PopoverTrigger>
              <PopoverContent data-testid="floating" onEscapeKeyDown={(event) => asked.push(event)}>
                <input data-testid="reason" defaultValue="Test" />
              </PopoverContent>
            </Popover>
          </>
        );
      }
      page = mountFace(<WithField />);
      await page.openFrom("door-a");
      await press("float-door");
      act(() => page?.byTestId("reason").focus());

      await pressImeEscape(shape, { code });
      expect(present("floating")).toBe(true);
      expect(present("face")).toBe(true);
      expect((page.byTestId("reason") as HTMLInputElement).value).toBe("Test");
      expect(asked).toEqual([]);

      await waitPastSamePressWindow();
      const plain = pressEscapeOnFocus();
      expect(asked).toEqual([plain]);
      expect(present("floating")).toBe(false);
      expect(present("face")).toBe(true);
    },
  );
});
