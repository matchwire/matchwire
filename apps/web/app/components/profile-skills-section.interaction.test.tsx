// @vitest-environment jsdom
import type { Skill } from "@matchwire/schema";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, data, useLoaderData, useRevalidator } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue as setValue } from "../testing/ime-interaction-test-utils";
import { EntryFormShell } from "./profile-entry-form";
import { SkillsSection } from "./profile-skills-section";
import { readBeforeOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

/**
 * The combobox add flow through real DOM events: picking a harvested
 * suggestion, registering the typed text, and the paste fast path each fire
 * ONE `bulk-add-skills` action; candidates and the register row are
 * suppressed for terms the person already holds under the normalized key.
 * The combobox's own keyboard/IME behavior is pinned by the TermCombobox
 * tests; the server contract by `profile.integration.test.ts`.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ENTRIES: Skill[] = [
  { name: "Go", provenance: "provided" },
  { name: "Elixir", provenance: "provided" },
];
const HITS = [{ display: "TypeScript" }, { display: "Go" }];

interface BulkSubmission {
  action: string;
  names: string[];
  expectedVersion: string;
}

let container: HTMLElement;
let root: Root;
let submissions: BulkSubmission[];

async function mount(
  renderForm: ComponentProps<typeof SkillsSection>["renderForm"] = () => null,
): Promise<void> {
  submissions = [];
  const Stub = createRoutesStub([
    {
      path: "/profile",
      Component: () => <SkillsSection entries={ENTRIES} version={3} renderForm={renderForm} />,
      action: async ({ request }) => {
        const form = await request.formData();
        submissions.push({
          action: String(form.get("_action")),
          names: JSON.parse(String(form.get("names"))) as string[],
          expectedVersion: String(form.get("expectedVersion")),
        });
        return { ok: true, version: 3 + submissions.length };
      },
    },
    { path: "/api/skills", loader: () => ({ hits: HITS }) },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function input(): HTMLInputElement {
  const element = byTestId("skills-bulk-input");
  if (element === null) throw new Error("skills combobox input missing");
  return element as HTMLInputElement;
}

async function openAdd(): Promise<void> {
  await act(async () => {
    byTestId("skills-add")?.click();
  });
}

/** Real-timer wait until the listbox contains the given text. */
async function settleText(text: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (byTestId("skills-bulk-listbox")?.textContent?.includes(text) !== true) {
    if (Date.now() > deadline) throw new Error(`listbox never showed ${text}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

/** Real-timer wait until a submission lands on the stub action. */
async function settleSubmissions(count: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (submissions.length < count) {
    if (Date.now() > deadline) throw new Error("bulk submission never arrived");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

it("applies coarse-hit-target directly to skill name edit buttons without visual changes (D-276)", async () => {
  await mount();
  const edit = byTestId("skills-edit-0");
  if (edit === null) throw new Error("skills-edit-0 missing");
  expect(edit.tagName).toBe("BUTTON");
  expect(edit.textContent).toBe("Go");
  expect(edit.classList.contains("coarse-hit-target")).toBe(true);
  expect(edit.classList.contains("hover:underline")).toBe(true);
  expect(edit.classList.contains("rounded-input")).toBe(true);
});

describe("adding skills via combobox", () => {
  it("sends one bulk-add-skills entry, clears the field and keeps the panel open after selection (AC1)", async () => {
    await mount();
    await openAdd();
    await setValue(input(), "types");
    await settleText("TypeScript");

    const option = byTestId("skills-bulk-option-0");
    await act(async () => {
      option?.click();
    });
    await settleSubmissions(1);

    expect(submissions[0]).toEqual({
      action: "bulk-add-skills",
      names: ["TypeScript"],
      expectedVersion: "3",
    });
    expect(input().value).toBe("");
    expect(byTestId("skills-bulk")).not.toBeNull();
  });

  it("submits the new skill exactly as entered (AC2)", async () => {
    await mount();
    await openAdd();
    await setValue(input(), "Party tricks");
    const deadline = Date.now() + 3000;
    while (byTestId("skills-bulk-create") === null) {
      if (Date.now() > deadline) throw new Error("create row never appeared");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
    expect(byTestId("skills-bulk-create")?.textContent).toContain("「Party tricks」を新規登録");

    await act(async () => {
      byTestId("skills-bulk-create")?.click();
    });
    await settleSubmissions(1);
    expect(submissions[0]?.names).toEqual(["Party tricks"]);
  });

  it("splits pasted Japanese commas, commas and newlines into one batch (AC3)", async () => {
    await mount();
    await openAdd();
    // The paste is intercepted at the clipboard — an <input> would strip the
    // newline before any change event could see it.
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: { getData: () => "Rust、Zig,Haskell\nRust" },
    });
    await act(async () => {
      input().dispatchEvent(paste);
    });

    await settleSubmissions(1);
    // Split on Japanese and ASCII commas and newlines, then deduplicate within one batch.
    expect(paste.defaultPrevented).toBe(true);
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.names).toEqual(["Rust", "Zig", "Haskell"]);
    expect(input().value).toBe("");
  });

  it("submits the preceding term as one item when typing a Japanese comma (AC3)", async () => {
    await mount();
    await openAdd();
    await setValue(input(), "Elm、");

    await settleSubmissions(1);
    expect(submissions[0]?.names).toEqual(["Elm"]);
    expect(input().value).toBe("");
  });

  it("suppresses normalized duplicates in suggestions, creation and pasted tokens (AC4)", async () => {
    await mount();
    await openAdd();
    // "GO" normalizes to the existing "Go": the hit is filtered out and no
    // register row appears — only the unrelated hit remains offerable.
    await setValue(input(), "GO");
    await settleText("TypeScript");
    expect(byTestId("skills-bulk-listbox")?.textContent).not.toContain("Go");
    expect(byTestId("skills-bulk-create")).toBeNull();

    // The paste lane applies the same suppression per token.
    await setValue(input(), "go、Rust");
    await settleSubmissions(1);
    expect(submissions[0]?.names).toEqual(["Rust"]);
  });
});

describe("restoring skill editor focus on close", () => {
  it("focuses the same skill name button one frame after closing its form", async () => {
    await mount(({ onClose }) => (
      <button type="button" data-testid="skills-form-submit" onClick={onClose}>
        Save
      </button>
    ));
    await act(async () => byTestId("skills-edit-0")?.click());
    const submit = byTestId("skills-form-submit");
    if (submit === null) throw new Error("skills-form-submit not rendered");
    submit.focus();
    await act(async () => submit.click());
    expect(byTestId("skills-form-submit")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(byTestId("skills-edit-0"));
  });
});

describe("initial focus in the skill editor and add panel", () => {
  /** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
  async function beat(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function press(testId: string): Promise<void> {
    const hand = byTestId(testId);
    if (hand === null) throw new Error(`${testId} not rendered`);
    hand.focus();
    await act(async () => hand.click());
  }

  it("focuses the skill name field one frame after opening even with the original button present", async () => {
    await mount(({ initial, onClose }) => (
      <EntryFormShell
        testId="skills-form"
        submitLabel="Save"
        busy={false}
        failure={null}
        onSubmit={onClose}
        onCancel={onClose}
      >
        <input data-testid="skills-form-name" defaultValue={initial.name} />
      </EntryFormShell>
    ));
    await readBeforeOverlayOpenFocus(
      () => press("skills-edit-0"),
      () => expect(document.activeElement).toBe(byTestId("skills-edit-0")),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("skills-form-name"));

    // Another skill's name button, with the form still open: that skill's form, and its field.
    await press("skills-edit-1");
    await beat();
    const name = byTestId("skills-form-name") as HTMLInputElement;
    expect(name.value).toBe(ENTRIES[1]?.name);
    expect(document.activeElement).toBe(name);
  });

  it("focuses search on Add skill and restores the opener on Close", async () => {
    await mount();
    await readBeforeOverlayOpenFocus(
      () => press("skills-add"),
      () => expect(document.activeElement).toBe(document.body),
    );
    await beat();
    expect(document.activeElement).toBe(input());

    await readBeforeOverlayOpenFocus(
      () => press("skills-bulk-close"),
      () => expect(document.activeElement).toBe(document.body),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("skills-add"));
  });
});

describe("moving focus to a neighbor or Add skill after removal", () => {
  let removals: number[];
  /** The next removal is refused with this answer instead of taking the chip. */
  let refusal: unknown;
  /** A saved rename as the page sees it: the list read again with one name changed. */
  let renameAndReread: (from: string, to: string) => Promise<void>;

  async function mountList(names: string[]): Promise<void> {
    let entries: Skill[] = names.map((name) => ({ name, provenance: "provided" }));
    removals = [];
    refusal = undefined;
    const Stub = createRoutesStub([
      {
        path: "/profile",
        loader: () => ({ entries }),
        HydrateFallback: () => null,
        Component: () => {
          const { revalidate } = useRevalidator();
          renameAndReread = async (from, to) => {
            entries = entries.map((entry) =>
              entry.name === from ? { ...entry, name: to } : entry,
            );
            await act(async () => revalidate());
            await reread();
          };
          return (
            <SkillsSection
              entries={useLoaderData<{ entries: Skill[] }>().entries}
              version={3}
              renderForm={() => null}
            />
          );
        },
        action: async ({ request }) => {
          const index = Number((await request.formData()).get("index"));
          removals.push(index);
          if (refusal !== undefined) return refusal;
          entries = entries.filter((_, at) => at !== index);
          return { ok: true, version: 3 + removals.length };
        },
      },
    ]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <Stub initialEntries={["/profile"]} />
        </I18nextProvider>,
      );
    });
    await reread();
  }

  /** The removal's answer and the reread behind it. */
  async function reread(): Promise<void> {
    for (let tick = 0; tick < 6; tick += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  const chips = (): HTMLElement[] =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-testid^='skills-entry-']"));
  const chipOf = (name: string): HTMLElement => {
    const chip = chips().find((candidate) => candidate.textContent?.startsWith(name));
    if (chip === undefined) throw new Error(`${name} chip missing`);
    return chip;
  };
  const removeOf = (name: string): HTMLElement => {
    const hand = chipOf(name).querySelector<HTMLElement>("[data-testid^='skills-remove-']");
    if (hand === null) throw new Error(`${name} remove missing`);
    return hand;
  };
  /** A press as the keyboard makes it: the hand holds the focus, the click counts no pointer. */
  async function pressRemove(name: string): Promise<void> {
    const hand = removeOf(name);
    hand.focus();
    await act(async () => hand.click());
  }

  it("selects the next or previous chip or Add skill and preserves the same focused skill after refresh", async () => {
    await mountList(["Go", "Rust", "Zig", "Elixir"]);

    // The first: the chip after it, at the press — before any answer.
    const rust = chipOf("Rust");
    await pressRemove("Go");
    expect(document.activeElement).toBe(rust);
    expect(rust.tabIndex).toBe(-1);
    expect(rust.tagName).toBe("LI");
    await reread();
    expect(removals).toEqual([0]);
    expect(chips().map((chip) => chip.querySelector("button")?.textContent)).toEqual([
      "Rust",
      "Zig",
      "Elixir",
    ]);
    // Renumbered by the reread, and still the chip the focus landed on.
    expect(document.activeElement).toBe(rust);
    expect(rust.getAttribute("data-testid")).toBe("skills-entry-0");
    expect(rust.querySelector("button")?.textContent).toBe("Rust");

    // A middle one: the chip after it.
    const elixir = chipOf("Elixir");
    await pressRemove("Zig");
    expect(document.activeElement).toBe(elixir);
    await reread();
    expect(document.activeElement).toBe(elixir);
    expect(elixir.querySelector("button")?.textContent).toBe("Elixir");

    // The last one: none follows, so the chip before it.
    await pressRemove("Elixir");
    await reread();
    expect(document.activeElement).toBe(chipOf("Rust"));

    // The only one: the door that adds a skill.
    await pressRemove("Rust");
    await reread();
    expect(chips()).toHaveLength(0);
    expect(document.activeElement).toBe(byTestId("skills-add"));
  });

  it("preserves the renamed chip element and button focus after refresh", async () => {
    await mountList(["Go", "Rust", "Zig"]);
    const chip = chipOf("Rust");
    const door = chip.querySelector<HTMLElement>("[data-testid^='skills-edit-']");
    door?.focus();
    await renameAndReread("Rust", "Rust lang");
    expect(chipOf("Rust lang")).toBe(chip);
    expect(document.activeElement).toBe(door);
    expect(door?.isConnected).toBe(true);
  });

  it("closes the add panel and focuses Add skill after removing the last chip", async () => {
    await mountList(["Go"]);
    await openAdd();
    await pressRemove("Go");
    expect(byTestId("skills-bulk")).toBeNull();
    expect(document.activeElement).toBe(byTestId("skills-add"));
    await reread();
    expect(document.activeElement).toBe(byTestId("skills-add"));
  });

  it("skips focus() for unfocused or non-keyboard activation", async () => {
    await mountList(["Go", "Rust", "Zig"]);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await act(async () => removeOf("Go").click());
    await reread();
    expect(removals).toEqual([0]);
    expect(focus).not.toHaveBeenCalled();

    const hand = removeOf("Rust");
    hand.focus();
    focus.mockClear();
    await act(async () => {
      hand.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await reread();
    expect(removals).toEqual([0, 0]);
    expect(focus).not.toHaveBeenCalled();
    focus.mockRestore();
  });

  it("keeps focus on the destination chip when refusal restores a removed chip", async () => {
    await mountList(["Go", "Rust"]);
    refusal = data({ error: "Could not delete." }, { status: 409 });
    const rust = chipOf("Rust");
    await pressRemove("Go");
    expect(document.activeElement).toBe(rust);
    await reread();
    expect(chips().map((chip) => chip.querySelector("button")?.textContent)).toEqual([
      "Go",
      "Rust",
    ]);
    expect(document.activeElement).toBe(rust);
  });
});
