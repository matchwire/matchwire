// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue as setValue } from "../testing/ime-interaction-test-utils";
import type { ProfileIntentData } from "./profile-entry-form";
import { WorkEntryForm } from "./profile-work-section";

/**
 * The company-name field as a single-value combobox through real DOM events:
 * the input IS the value (free text posts exactly as typed), picking a
 * candidate settles its string with no hidden id and no immediate save, the
 * person's OTHER entries' names surface on empty expansion regardless of the
 * aggregate's k-threshold, and single mode offers no register row. Keyboard
 * and IME behavior is pinned by the TermCombobox tests.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const AGGREGATE_HITS = [{ display: "Hoge Inc." }];
const OWN_CANDIDATES = ["ACME Ltd.", "Hoge Design Dept."];

let container: HTMLElement;
let root: Root;
let submitted: Array<{ action: string; entry: { name?: string } }>;

async function mount(actionData: ProfileIntentData = { ok: true, version: 6 }): Promise<void> {
  submitted = [];
  const Stub = createRoutesStub([
    {
      path: "/profile",
      Component: () => (
        <WorkEntryForm
          index={2}
          version={5}
          companyNameCandidates={OWN_CANDIDATES}
          onClose={() => undefined}
        />
      ),
      action: async ({ request }) => {
        const form = await request.formData();
        submitted.push({
          action: String(form.get("_action")),
          entry: JSON.parse(String(form.get("entry"))) as { name?: string },
        });
        return actionData;
      },
    },
    { path: "/api/companies", loader: () => ({ hits: AGGREGATE_HITS }) },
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
  const element = byTestId("work-form-name-input");
  if (element === null) throw new Error("company combobox input missing");
  return element as HTMLInputElement;
}

async function focusInput(): Promise<void> {
  await act(async () => {
    input().focus();
    input().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
}

/** Real-timer wait until the listbox contains the given text. */
async function settleText(text: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (byTestId("work-form-name-listbox")?.textContent?.includes(text) !== true) {
    if (Date.now() > deadline) throw new Error(`listbox never showed ${text}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

describe("single-value company name combobox", () => {
  it("offers previous employers on empty input regardless of threshold and commits the selection as text (AC1)", async () => {
    await mount();
    await focusInput();

    const listbox = byTestId("work-form-name-listbox");
    expect(listbox).not.toBeNull();
    const labels = [...(listbox?.querySelectorAll("[role='option']") ?? [])].map(
      (option) => option.textContent,
    );
    expect(labels).toEqual(OWN_CANDIDATES);

    await act(async () => {
      (listbox!.querySelector("[role='option']") as HTMLElement).click();
    });
    // The pick settles the plain string — no save fires, no hidden id exists.
    expect(input().value).toBe("ACME Ltd.");
    expect(submitted).toHaveLength(0);
    expect(byTestId("work-form-name-listbox")).toBeNull();
    expect(document.querySelector("input[type='hidden'][value='ACME Ltd.']")).toBeNull();
  });

  it("prioritizes personal suggestions while typing and accepts aggregate choices as text (AC2)", async () => {
    await mount();
    await setValue(input(), "hoge");
    await settleText("Hoge Inc.");

    // The person's own spelling outranks the aggregate's row.
    const labels = [
      ...(byTestId("work-form-name-listbox")?.querySelectorAll("[role='option']") ?? []),
    ].map((option) => option.textContent);
    expect(labels).toEqual(["Hoge Design Dept.", "Hoge Inc."]);

    await act(async () => {
      (byTestId("work-form-name-option-1") as HTMLElement).click();
    });
    expect(input().value).toBe("Hoge Inc.");
  });

  it("keeps typed names on Enter and selects suggestions with Down then Enter", async () => {
    const press = (key: string) =>
      act(async () => {
        input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    await mount();
    await setValue(input(), "hoge");
    await settleText("Hoge Inc.");

    await press("Enter");
    expect(input().value).toBe("hoge");
    expect(byTestId("work-form-name-listbox")).toBeNull();
    expect(submitted).toHaveLength(0);

    await setValue(input(), "hog");
    await settleText("Hoge Inc.");
    await press("ArrowDown");
    await press("Enter");
    expect(input().value).toBe("Hoge Design Dept.");
    expect(submitted).toHaveLength(0);
  });

  it("starts with no previous employer selected on empty input and accepts Down then Enter", async () => {
    const press = (key: string) =>
      act(async () => {
        input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    await mount();
    await focusInput();

    const listbox = byTestId("work-form-name-listbox");
    expect(listbox?.querySelectorAll("[role='option']")).toHaveLength(OWN_CANDIDATES.length);
    expect(listbox?.querySelectorAll("[aria-selected='true']")).toHaveLength(0);
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);

    await press("ArrowDown");
    await press("Enter");
    expect(input().value).toBe("ACME Ltd.");
  });

  it("keeps free text without a creation row in single-value mode (AC3)", async () => {
    await mount();
    await setValue(input(), "Unknown Company");
    // Give the debounce a beat: no create row may ever appear in single mode.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(byTestId("work-form-name-create")).toBeNull();
    expect(input().value).toBe("Unknown Company");

    await setValue(byTestId("work-form-position") as HTMLInputElement, "Engineer");
    await act(async () => {
      byTestId("work-form-submit")?.click();
    });
    const deadline = Date.now() + 3000;
    while (submitted.length === 0) {
      if (Date.now() > deadline) throw new Error("entry submit never arrived");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
    expect(submitted[0]?.action).toBe("upsert-entry");
    expect(submitted[0]?.entry.name).toBe("Unknown Company");
  });

  it("returns focus to company name from the save error summary link", async () => {
    // The combobox stamps its testid on the INPUT (`work-form-name-input`),
    // so the shell's fieldTargets must point there — a bare `work-form-name`
    // matches nothing and the link would silently no-op.
    await mount({ fieldErrors: [{ path: "work.2.name", message: "Required field." }] });
    await act(async () => {
      byTestId("work-form-submit")?.click();
    });
    const deadline = Date.now() + 3000;
    while (byTestId("work-form-field-errors") === null) {
      if (Date.now() > deadline) throw new Error("field-error summary never appeared");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
    const link = byTestId("work-form-field-errors")?.querySelector("a");
    expect(link?.textContent).toBe("Required field.");
    await act(async () => {
      (link as HTMLElement).click();
    });
    expect(document.activeElement).toBe(input());
  });
});
