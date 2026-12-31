// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  expectImeEnterContract,
  inputByTestId,
  pressEnter,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { InstructedRewrite, REWRITE_PRESET_KEYS, type RewriteControl } from "./rewrite-parts";

const instructed = vi.fn<(instruction: string) => void>();
const parentSave = vi.fn();
const control: RewriteControl = {
  busy: false,
  disabled: false,
  beautify: vi.fn(),
  instructed,
};
const INSTRUCTION = "Add figures and shorten";

it("InstructedRewrite ignores three IME sequences and runs only rewrite on plain Enter (AC5)", async () => {
  await expectImeEnterContract({
    view: () => (
      <I18nextProvider i18n={jaTestInstance()}>
        <form
          data-testid="parent-form"
          onSubmit={(event) => {
            event.preventDefault();
            parentSave();
          }}
        >
          <InstructedRewrite control={control} testId="tell-rewrite" />
          <button type="submit">Save</button>
        </form>
      </I18nextProvider>
    ),
    inputTestId: "tell-rewrite-instruction",
    value: INSTRUCTION,
    reset: () => {
      instructed.mockClear();
      parentSave.mockClear();
    },
    afterKeyDown: (event, facts, container) => {
      if (event.defaultPrevented || facts.isComposing === true) return;
      container
        .querySelector<HTMLFormElement>("[data-testid='parent-form']")
        ?.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    },
    assertBlocked: () => {
      expect(instructed).not.toHaveBeenCalled();
      expect(parentSave).not.toHaveBeenCalled();
    },
    assertAllowed: (_container, input) => {
      expect(instructed).toHaveBeenCalledExactlyOnceWith(INSTRUCTION);
      expect(parentSave).not.toHaveBeenCalled();
      expect(input.value).toBe(INSTRUCTION);
    },
  });
});

/** Fresh chip surface per case: the import-review opt-in shape with the ja catalog. */
function makeChipCase(): { view: ReactNode; instructed: ReturnType<typeof vi.fn> } {
  const localInstructed = vi.fn<(instruction: string) => void>();
  const localControl: RewriteControl = {
    busy: false,
    disabled: false,
    beautify: vi.fn(),
    instructed: localInstructed,
  };
  return {
    view: (
      <I18nextProvider i18n={jaTestInstance()}>
        <InstructedRewrite
          control={localControl}
          testId="import-rewrite-k"
          presets={REWRITE_PRESET_KEYS}
        />
      </I18nextProvider>
    ),
    instructed: localInstructed,
  };
}

async function clickByTestId(container: HTMLElement, testId: string): Promise<void> {
  const el = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
  if (el === null) throw new Error(`${testId} missing`);
  await act(async () => el.click());
}

it("fills empty instructions with the chip label, focuses the field and sends the visible text (AC1)", async () => {
  const { view, instructed: localInstructed } = makeChipCase();
  await withMountedDom(view, async (container) => {
    const input = inputByTestId(container, "import-rewrite-k-instruction");
    await clickByTestId(container, "import-rewrite-k-preset-concise");
    expect(input.value).toBe("簡潔に");
    expect(document.activeElement).toBe(input);
    await clickByTestId(container, "import-rewrite-k-run");
    expect(localInstructed).toHaveBeenCalledExactlyOnceWith("簡潔に");
  });
});

it("applies coarse-hit-target directly to preset pills without changing their shape (D-276)", async () => {
  const { view } = makeChipCase();
  await withMountedDom(view, async (container) => {
    const chips = REWRITE_PRESET_KEYS.map((key) => {
      const chip = container.querySelector<HTMLElement>(
        `[data-testid='import-rewrite-k-preset-${key}']`,
      );
      if (chip === null) throw new Error(`preset ${key} missing`);
      return chip;
    });
    expect(chips.length).toBeGreaterThan(0);
    for (const chip of chips) {
      expect(chip.tagName).toBe("BUTTON");
      for (const name of ["coarse-hit-target", "rounded-full", "text-meta", "inline-flex"]) {
        expect(chip.classList.contains(name), name).toBe(true);
      }
    }
  });
});

it("appends labels with Japanese commas on every click including repeated choices (AC2)", async () => {
  const { view } = makeChipCase();
  await withMountedDom(view, async (container) => {
    const input = inputByTestId(container, "import-rewrite-k-instruction");
    await setInputValue(input, "Lead with results");
    await clickByTestId(container, "import-rewrite-k-preset-concise");
    expect(input.value).toBe("Lead with results、簡潔に");
    // No dedupe: the input is the user's to edit, repeats stay visible.
    await clickByTestId(container, "import-rewrite-k-preset-concise");
    expect(input.value).toBe("Lead with results、簡潔に、簡潔に");
  });
});

it("shows a disabled outline action with emptyHint until instructions switch it to solid without a hint (AC4)", async () => {
  const { view } = makeChipCase();
  await withMountedDom(view, async (container) => {
    const input = inputByTestId(container, "import-rewrite-k-instruction");
    const run = container.querySelector<HTMLButtonElement>("[data-testid='import-rewrite-k-run']");
    if (run === null) throw new Error("run button missing");
    expect(run.disabled).toBe(true);
    expect(run.className).not.toContain("bg-wire-solid");
    const hint = container.querySelector("[data-testid='import-rewrite-k-empty-hint']");
    expect(hint).not.toBeNull();
    expect(hint?.id).toBeTruthy();
    expect(input.getAttribute("aria-describedby")).toBe(hint?.id);
    await clickByTestId(container, "import-rewrite-k-preset-resultsFirst");
    expect(run.disabled).toBe(false);
    expect(run.className).toContain("bg-wire-solid");
    expect(input.getAttribute("aria-describedby")).toBeNull();
    expect(container.querySelector("[data-testid='import-rewrite-k-empty-hint']")).toBeNull();
  });
});

it("prevents plain Enter without rewriting when instructions are empty (AC7)", async () => {
  const { view, instructed: localInstructed } = makeChipCase();
  await withMountedDom(view, async (container) => {
    const event = await pressEnter(inputByTestId(container, "import-rewrite-k-instruction"));
    expect(localInstructed).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });
});

it("links the input to a hint ID that excludes the test name derived from input text", async () => {
  const ENTRY_MARK = "probe entry key mark";
  const view = (
    <I18nextProvider i18n={jaTestInstance()}>
      <InstructedRewrite control={control} testId={`import-rewrite-${ENTRY_MARK}`} />
      <InstructedRewrite control={control} testId="import-rewrite-other" />
    </I18nextProvider>
  );
  await withMountedDom(view, async (container) => {
    const hint = container.querySelector(`[data-testid='import-rewrite-${ENTRY_MARK}-empty-hint']`);
    const other = container.querySelector("[data-testid='import-rewrite-other-empty-hint']");
    const input = inputByTestId(container, `import-rewrite-${ENTRY_MARK}-instruction`);
    expect(hint?.id).toBeTruthy();
    expect(hint?.id).not.toContain(ENTRY_MARK);
    expect(input.getAttribute("aria-describedby")).toBe(hint?.id);
    expect(document.getElementById(hint?.id ?? "")).toBe(hint);
    // One id per control on the page.
    expect(other?.id).toBeTruthy();
    expect(other?.id).not.toBe(hint?.id);
    for (const element of container.querySelectorAll("[id]")) {
      expect(element.id).not.toContain(ENTRY_MARK);
    }
  });
});
