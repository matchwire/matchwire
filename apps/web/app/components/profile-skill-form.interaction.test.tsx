// @vitest-environment jsdom
import { normalizeSkillTerm } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue as setValue } from "../testing/ime-interaction-test-utils";
import { SkillEntryForm } from "./profile-editor";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const AGGREGATE = [{ display: "TypeScript" }, { display: "React" }];

interface EntrySubmission {
  action: string;
  entry: { name?: string };
}

let container: HTMLElement;
let root: Root;
let submitted: EntrySubmission[];

async function mount(args: {
  initialName: string;
  siblingNames: readonly string[];
}): Promise<void> {
  submitted = [];
  const Stub = createRoutesStub([
    {
      path: "/profile",
      Component: () => (
        <SkillEntryForm
          initial={{ name: args.initialName, provenance: "provided" }}
          index={0}
          version={3}
          onClose={() => undefined}
          siblingSkillKeys={args.siblingNames.map((name) => normalizeSkillTerm(name))}
        />
      ),
      action: async ({ request }) => {
        const form = await request.formData();
        submitted.push({
          action: String(form.get("_action")),
          entry: JSON.parse(String(form.get("entry"))) as { name?: string },
        });
        return { ok: true, version: 4 };
      },
    },
    {
      path: "/api/skills",
      loader: ({ request }) => {
        // Query-aware like the real aggregate: substring match on the fold.
        const key = normalizeSkillTerm(new URL(request.url).searchParams.get("q") ?? "");
        return { hits: AGGREGATE.filter((hit) => normalizeSkillTerm(hit.display).includes(key)) };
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
  const element = byTestId("skills-form-name-input");
  if (element === null) throw new Error("skill name combobox input missing");
  return element as HTMLInputElement;
}

/** Real-timer wait until the listbox contains the given text. */
async function settleText(text: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (byTestId("skills-form-name-listbox")?.textContent?.includes(text) !== true) {
    if (Date.now() > deadline) throw new Error(`listbox never showed ${text}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

/** Give the 300ms search debounce a beat — for asserting something stays absent. */
async function debounceBeat(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
}

/** Real-timer wait until a submission lands on the stub action. */
async function settleSubmissions(count: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (submitted.length < count) {
    if (Date.now() > deadline) throw new Error("entry submit never arrived");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

const nameFieldError = (): string | null =>
  container.querySelector("[data-testid='skills-form-name-field'] .text-error-text")?.textContent ??
  null;

describe("skill editor name combobox", () => {
  it("fills the selected suggestion's existing display name and still requires explicit saving (AC2)", async () => {
    await mount({ initialName: "Go", siblingNames: ["React"] });
    await setValue(input(), "types");
    await settleText("TypeScript");

    await act(async () => {
      byTestId("skills-form-name-option-0")?.click();
    });
    expect(input().value).toBe("TypeScript");
    expect(submitted).toHaveLength(0);
  });

  it("blocks creation and saving with a field error on normalized sibling collisions (AC2)", async () => {
    await mount({ initialName: "Go", siblingNames: ["TypeScript"] });
    // The full-width respelling collides with the sibling's normalized key:
    // the colliding hit is dropped and no register row may ever appear.
    await setValue(input(), "Ｔｙｐｅｓｃｒｉｐｔ");
    await debounceBeat();
    expect(byTestId("skills-form-name-create")).toBeNull();
    expect(byTestId("skills-form-name-listbox")?.textContent ?? "").not.toContain("TypeScript");

    // The save stops client-side: no POST, the name field carries the copy.
    await act(async () => {
      byTestId("skills-form-submit")?.click();
    });
    await debounceBeat();
    expect(submitted).toHaveLength(0);
    expect(nameFieldError()).toBe("同じスキルが既にあります。");

    // Editing the name clears the error; a non-colliding name saves.
    await setValue(input(), "Rust");
    expect(nameFieldError()).toBeNull();
    await act(async () => {
      byTestId("skills-form-submit")?.click();
    });
    await settleSubmissions(1);
    expect(submitted[0]?.action).toBe("upsert-entry");
    expect(submitted[0]?.entry.name).toBe("Rust");
  });

  it("allows resaving the initial name with the current entry excluded from siblings (AC2)", async () => {
    await mount({ initialName: "Go", siblingNames: ["TypeScript"] });
    await act(async () => {
      byTestId("skills-form-submit")?.click();
    });
    await settleSubmissions(1);
    expect(submitted[0]?.entry.name).toBe("Go");
  });
});
