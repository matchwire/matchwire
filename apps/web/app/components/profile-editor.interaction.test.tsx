// @vitest-environment jsdom
import type { CandidateProfile, WorkEntry } from "@matchwire/schema";
import { BASICS_SUMMARY_MAX_LENGTH, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { act, type ComponentProps, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaProfileCatalog from "../locales/ja/profile.json";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import { ExtraEntryForm, LanguageEntryForm, ProfileEditor } from "./profile-editor";
import { WorkEntryForm } from "./profile-work-section";
import { Toaster } from "./ui/toast";
import { readBeforeOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REQUIRED_COPY = jaProfileCatalog.editor.error.required;

let container: HTMLElement;
let root: Root;
/** Every action invocation parks here until the test resolves it. */
let pending: Array<{ form: Record<string, unknown>; resolve: (value: unknown) => void }>;

async function mount(children: React.ReactNode): Promise<void> {
  pending = [];
  const router = createMemoryRouter(
    [
      {
        path: "/profile",
        loader: () => ({}),
        action: async ({ request }) => {
          const form = Object.fromEntries((await request.formData()).entries());
          return await new Promise((resolve) => pending.push({ form, resolve }));
        },
        HydrateFallback: () => null,
        element: (
          <>
            {children}
            <Toaster />
          </>
        ),
      },
      { path: "/api/skills", loader: () => ({ hits: [] }) },
      // The work entry form's company name combobox fetches suggestions too.
      { path: "/api/companies", loader: () => ({ hits: [] }) },
    ],
    { initialEntries: ["/profile"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  await flush();
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

/** Let the router process a resolved action/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function inputOf(testId: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`[data-testid='${testId}']`);
  if (input === null) throw new Error(`${testId} not rendered`);
  return input;
}

function click(testId: string): void {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
  if (button === null) throw new Error(`${testId} not rendered`);
  button.click();
}

function sectionStatus(testId: string): string | null | undefined {
  return container.querySelector(`[data-testid='${testId}-status']`)?.textContent;
}

/** The Field error line under the control that owns `testId`. */
function fieldErrorTextOf(testId: string): string | null {
  // A Field wraps its control in a <label> and keeps the error box beside
  // that label, inside the Field's own box (D-215); combobox fields use a
  // Field-less shell (`<base>-field`) because a listbox must not live inside
  // a label.
  const scope =
    inputOf(testId).closest("label")?.parentElement ??
    document.querySelector(`[data-testid='${testId.replace(/-input$/, "")}-field']`);
  if (scope === null) throw new Error(`${testId} has no field scope`);
  return scope.querySelector(".text-error-text")?.textContent ?? null;
}

function textareaOf(testId: string): HTMLTextAreaElement {
  const textarea = container.querySelector<HTMLTextAreaElement>(`[data-testid='${testId}']`);
  if (textarea === null) throw new Error(`${testId} not rendered`);
  return textarea;
}

/** `setInputValue`'s textarea sibling — the native setter lives on a different prototype. */
async function setTextareaValue(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const WORK_ENTRY: WorkEntry = {
  name: "Acme Inc.",
  position: "Engineer",
  provenance: "provided",
};

const PROFILE: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
};
/** The loader's contact projection — a sign-in email always exists; the number is the variable half. */
const CONTACTS = { email: "hanako@example.com", phone: null };

describe("preserving link drafts during pending requests", () => {
  it("keeps an unsubmitted URL after successfully deleting an existing link", async () => {
    await mount(
      <ProfileEditor
        profile={{
          ...PROFILE,
          basics: {
            ...PROFILE.basics,
            profiles: [{ network: "web", url: "https://old.example.com/" }],
          },
        }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    await setInputValue(inputOf("links-url-input"), "https://draft.example.com/");
    await act(async () => click("links-remove-0"));
    await flush();
    expect(inputOf("links-url-input").readOnly).toBe(true);
    expect(pending).toHaveLength(1);
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(inputOf("links-url-input").value).toBe("https://draft.example.com/");
    expect(inputOf("links-url-input").readOnly).toBe(false);
    expect(sectionStatus("section-links")).toBe("編集中");
  });
});

describe("unsaved changes during work history rewrites", () => {
  const withWork: CandidateProfile = {
    ...PROFILE,
    work: [{ ...WORK_ENTRY, summary: "Developed a payment API" }],
  };
  const workStatus = () => sectionStatus("section-work");

  it("clears the scope after confirmation even when canceling only a preset", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await mount(<ProfileEditor profile={withWork} version={1} contacts={CONTACTS} />);
    await act(async () => click("work-rewrite-open"));
    await act(async () => click("work-rewrite-preset-concise"));
    expect(workStatus()).toBe("編集中");
    await act(async () => click("work-rewrite-cancel"));
    expect(confirm).toHaveBeenCalledOnce();
    expect(workStatus()).toBe("反映済み");
    confirm.mockRestore();
  });

  it("does not mark instructions saved on draft dismissal or application", async () => {
    await mount(<ProfileEditor profile={withWork} version={1} contacts={CONTACTS} />);
    await act(async () => click("work-rewrite-open"));
    await setInputValue(inputOf("work-rewrite-instruction"), "Keep it short");
    await act(async () => click("work-rewrite-run"));
    await act(async () => pending[0]?.resolve({ ok: true, text: "Improved achievement" }));
    await flush();
    await setInputValue(inputOf("work-rewrite-instruction"), "Another instruction");
    await act(async () => click("import-dismiss-rewrite-0"));
    expect(workStatus()).toBe("編集中");

    await act(async () => click("work-rewrite-run"));
    await act(async () => pending[1]?.resolve({ ok: true, text: "Another improvement" }));
    await flush();
    await setInputValue(inputOf("work-rewrite-instruction"), "One more instruction");
    await act(async () => click("import-apply-rewrite-0"));
    await act(async () => pending[2]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(workStatus()).toBe("編集中");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await act(async () => click("work-rewrite-cancel"));
    expect(workStatus()).toBe("反映済み");
    confirm.mockRestore();
  });
  it("keeps the unsaved guard when applying only one of two drafts", async () => {
    await mount(
      <ProfileEditor
        profile={{
          ...PROFILE,
          work: [
            { ...WORK_ENTRY, summary: "Achievement 1" },
            { ...WORK_ENTRY, position: "Lead", summary: "Achievement 2" },
          ],
        }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    await act(async () => click("work-rewrite-open"));
    await setInputValue(inputOf("work-rewrite-instruction"), "Keep it short");
    await act(async () => click("work-rewrite-run"));
    await act(async () => pending[0]?.resolve({ ok: true, text: "draft 1" }));
    await flush();
    const target = container.querySelector<HTMLSelectElement>(
      "[data-testid='work-rewrite-target']",
    );
    await act(async () => {
      if (target !== null) {
        target.value = "1";
        target.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    await act(async () => click("work-rewrite-run"));
    await act(async () => pending[1]?.resolve({ ok: true, text: "draft 2" }));
    await flush();
    await act(async () => click("import-apply-rewrite-0"));
    await act(async () => pending[2]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(container.querySelector("[data-testid='work-rewrite-draft-1']")).not.toBeNull();
    expect(workStatus()).toBe("編集中");
  });

  it("preserves a replacement draft at the same index when the original pending application succeeds", async () => {
    await mount(<ProfileEditor profile={withWork} version={1} contacts={CONTACTS} />);
    await act(async () => click("work-rewrite-open"));
    await setInputValue(inputOf("work-rewrite-instruction"), "Create A");
    await act(async () => click("work-rewrite-run"));
    await act(async () => pending[0]?.resolve({ ok: true, text: "draft A" }));
    await flush();
    await act(async () => click("import-apply-rewrite-0"));
    await setInputValue(inputOf("work-rewrite-instruction"), "Create B");
    await act(async () => click("work-rewrite-run"));
    await flush();
    await act(async () => pending[2]?.resolve({ ok: true, text: "draft B" }));
    await flush();
    await act(async () => pending[1]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(container.querySelector("[data-testid='work-rewrite-draft-0']")?.textContent).toContain(
      "draft B",
    );
    expect(workStatus()).toBe("編集中");
  });

  it("requires confirmation before deleting another row shifts index-based rewrite drafts", async () => {
    await mount(
      <ProfileEditor
        profile={{
          ...PROFILE,
          work: [
            { ...WORK_ENTRY, name: "Company A", summary: "Achievement A" },
            { ...WORK_ENTRY, name: "Company B", position: "Lead", summary: "Achievement B" },
          ],
        }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    await act(async () => click("work-rewrite-open"));
    const target = container.querySelector<HTMLSelectElement>(
      "[data-testid='work-rewrite-target']",
    );
    await act(async () => {
      if (target !== null) {
        target.value = "1";
        target.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    await setInputValue(inputOf("work-rewrite-instruction"), "Shorten B");
    await act(async () => click("work-rewrite-run"));
    await act(async () => pending[0]?.resolve({ ok: true, text: "Draft B" }));
    await flush();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await act(async () => click("work-rewrite-cancel"));
    confirm.mockReturnValue(false);

    await act(async () => click("work-remove-0"));
    expect(pending).toHaveLength(1);
    expect(container.querySelector("[data-testid='work-rewrite-draft-1']")).not.toBeNull();

    confirm.mockReturnValue(true);
    await act(async () => click("work-remove-0"));
    await flush();
    expect(pending).toHaveLength(2);
    expect(pending[1]?.form).toMatchObject({
      _action: "delete-entry",
      section: "work",
      index: "0",
    });
    expect(container.querySelector("[data-testid='work-rewrite-draft-1']")).toBeNull();
    confirm.mockRestore();
  });
});

const noop = () => {};

describe("preserving unexposed prose in additional sections", () => {
  const cases = [
    {
      section: "publications",
      initial: {
        name: "Old title",
        summary: "Saved summary",
        url: "https://example.com/old",
        provenance: "provided",
      },
      proseKey: "summary",
      prose: "Saved summary",
    },
    {
      section: "projects",
      initial: {
        name: "Old title",
        description: "Saved description",
        url: "https://example.com/old",
        provenance: "provided",
      },
      proseKey: "description",
      prose: "Saved description",
    },
    {
      section: "volunteer",
      initial: {
        organization: "Old organization",
        summary: "Saved summary",
        url: "https://example.com/old",
        provenance: "provided",
      },
      proseKey: "summary",
      prose: "Saved summary",
    },
  ] as const;

  it.each(cases)(
    "preserves hidden prose when editing an existing $section entry",
    async (entryCase) => {
      await mount(
        <ExtraEntryForm
          section={entryCase.section}
          initial={entryCase.initial}
          index={0}
          version={1}
          onClose={noop}
        />,
      );
      await setInputValue(inputOf(`${entryCase.section}-form-url`), "https://example.com/new");
      await act(async () => click(`${entryCase.section}-form-submit`));
      const submitted = JSON.parse(String(pending[0]?.form.entry)) as Record<string, unknown>;
      expect(submitted[entryCase.proseKey]).toBe(entryCase.prose);
      expect(submitted.url).toBe("https://example.com/new");
    },
  );

  it.each(cases)("omits hidden prose for manually added $section entries", async (entryCase) => {
    await mount(
      <ExtraEntryForm section={entryCase.section} index={0} version={1} onClose={noop} />,
    );
    await setInputValue(inputOf(`${entryCase.section}-form-title`), "New title");
    await act(async () => click(`${entryCase.section}-form-submit`));
    const submitted = JSON.parse(String(pending[0]?.form.entry)) as Record<string, unknown>;
    expect(submitted).not.toHaveProperty(entryCase.proseKey);
  });
});

type EditorProps = ComponentProps<typeof ProfileEditor>;

/** Updates land here so tests can re-render the mounted editor with new props. */
let updateEditorProps: (props: EditorProps) => void;

/** Keeps ProfileEditor mounted across prop changes, like a route revalidation does. */
function EditorPropsHarness({ initial }: { initial: EditorProps }) {
  const [props, setProps] = useState(initial);
  updateEditorProps = setProps;
  return <ProfileEditor {...props} />;
}

async function rerenderEditor(props: EditorProps): Promise<void> {
  await act(async () => updateEditorProps(props));
}

function basicsProfile(basics: CandidateProfile["basics"]): CandidateProfile {
  return { schemaVersion: CANDIDATE_PROFILE_VERSION, basics };
}

describe("language entry save payload (ADR-0174)", () => {
  it("writes only language, fluency and provenance when resaving", async () => {
    await mount(
      <LanguageEntryForm
        initial={{ language: "en", fluency: "fluent", provenance: "provided" }}
        index={0}
        version={3}
        onClose={noop}
      />,
    );
    click("languages-form-submit");
    await flush();
    expect(pending).toHaveLength(1);
    const entry = JSON.parse(String(pending[0]?.form.entry));
    expect(entry).toEqual({ language: "en", fluency: "fluent", provenance: "provided" });
  });
});

describe("immediate inline feedback for cleared required fields before saving", () => {
  it("reports a cleared company name before POST and clears the error on reentry", async () => {
    await mount(<WorkEntryForm initial={WORK_ENTRY} index={0} version={1} onClose={noop} />);
    await setInputValue(inputOf("work-form-name-input"), "");
    // The live message shows before any save request exists.
    expect(pending).toHaveLength(0);
    expect(fieldErrorTextOf("work-form-name-input")).toBe(REQUIRED_COPY);
    expect(inputOf("work-form-name-input").getAttribute("aria-invalid")).toBe("true");

    await setInputValue(inputOf("work-form-name-input"), "Acme Inc.");
    expect(fieldErrorTextOf("work-form-name-input")).toBeNull();
    expect(inputOf("work-form-name-input").getAttribute("aria-invalid")).toBeNull();
  });

  it("omits errors for untouched blank fields on new entries", async () => {
    await mount(<WorkEntryForm index={0} version={1} onClose={noop} />);
    expect(inputOf("work-form-name-input").value).toBe("");
    expect(fieldErrorTextOf("work-form-name-input")).toBeNull();
    // Editing ANOTHER field arms nothing on the untouched required one.
    await setInputValue(inputOf("work-form-department"), "Payments team");
    expect(fieldErrorTextOf("work-form-name-input")).toBeNull();
  });
});

describe("mapping server fieldErrors after basics submission without client blocking", () => {
  it("leaves name unmarked without live required errors and maps a server refusal to the name field", async () => {
    await mount(<ProfileEditor profile={basicsProfile({})} version={1} contacts={CONTACTS} />);
    const nameLabel = inputOf("basics-name").closest("label");
    // No legend: the only basics rule is the save choke's "cannot drop a
    // STORED name", which the form cannot know; the client never blocks and
    // a server refusal (clearing a saved name) still maps onto this field.
    expect(nameLabel?.textContent).not.toContain("必須");

    expect(inputOf("basics-name").value).toBe("");
    expect(fieldErrorTextOf("basics-name")).toBeNull();

    await act(async () => click("basics-save"));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toMatchObject({ _action: "update-basics" });
    const submitted = JSON.parse(String(pending[0]?.form.basics));
    expect(submitted).not.toHaveProperty("name");

    await act(async () =>
      pending[0]?.resolve(
        data({ fieldErrors: [{ path: "basics.name", message: REQUIRED_COPY }] }, { status: 400 }),
      ),
    );
    await flush();
    expect(fieldErrorTextOf("basics-name")).toBe(REQUIRED_COPY);
  });

  it("prefills and preserves one free-text name and sends only the trimmed name on change", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    expect(inputOf("basics-name").value).toBe("Hana Smith");
    await setInputValue(inputOf("basics-label"), "PM");
    await act(async () => click("basics-save"));
    expect(JSON.parse(String(pending[0]?.form.basics))).toEqual({
      name: "Hana Smith",
      label: "PM",
    });
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();

    await setInputValue(inputOf("basics-name"), " Hana Yamada ");
    await act(async () => click("basics-save"));
    expect(pending).toHaveLength(2);
    expect(JSON.parse(String(pending[1]?.form.basics))).toEqual({
      name: "Hana Yamada",
      label: "PM",
    });
  });

  it("omits the name after clearing a saved name", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    await setInputValue(inputOf("basics-name"), " ");
    await act(async () => click("basics-save"));
    expect(JSON.parse(String(pending[0]?.form.basics))).not.toHaveProperty("name");
  });

  it("shows mapped name errors in both the summary and field", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    await act(async () => click("basics-save"));
    expect(pending).toHaveLength(1);
    await act(async () =>
      pending[0]?.resolve(
        data({ fieldErrors: [{ path: "basics.name", message: REQUIRED_COPY }] }, { status: 400 }),
      ),
    );
    await flush();
    expect(fieldErrorTextOf("basics-name")).toBe(REQUIRED_COPY);
    expect(inputOf("basics-name").getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector("[data-testid='basics-field-errors']")?.textContent).toContain(
      REQUIRED_COPY,
    );
  });

  it("omits email input and payload while retaining the conflict banner", async () => {
    await mount(
      <ProfileEditor
        profile={PROFILE}
        version={1}
        contacts={{ email: "hanako@example.com", phone: "+81 9012345678" }}
      />,
    );
    expect(container.querySelector("[data-testid='basics-email']")).toBeNull();
    const block = container.querySelector("[data-testid='basics-contacts']");
    expect(block?.textContent).toContain("+81 9012345678");
    expect(block?.querySelectorAll("input, select, textarea, button")).toHaveLength(0);
    await setInputValue(inputOf("basics-label"), "Platform Engineer");
    await act(async () => click("basics-save"));
    const submittedBasics = JSON.parse(String(pending[0]?.form.basics)) as Record<string, unknown>;
    expect(submittedBasics).toEqual({ name: "Hana Smith", label: "Platform Engineer" });
    expect(submittedBasics).not.toHaveProperty("email");
    expect(submittedBasics).not.toHaveProperty("phone");

    // A conflict is an error-form failure and keeps the banner surface.
    await act(async () =>
      pending[0]?.resolve(
        data({ error: jaProfileCatalog.save.conflict, conflict: true }, { status: 409 }),
      ),
    );
    await flush();
    const banner = container.querySelector("[data-testid='basics-error']");
    expect(banner?.textContent).toBe(jaProfileCatalog.save.conflict);
  });

  it("shows only translated unmapped errors in the banner without raw paths", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    const invalidCopy = jaProfileCatalog.editor.error.invalid;
    await act(async () => click("basics-save"));
    await act(async () =>
      pending[0]?.resolve(
        data(
          {
            fieldErrors: [
              { path: "basics.name", message: REQUIRED_COPY },
              { path: "basics.location.countryCode", message: invalidCopy },
            ],
          },
          { status: 400 },
        ),
      ),
    );
    await flush();
    expect(fieldErrorTextOf("basics-name")).toBe(REQUIRED_COPY);
    const banner = container.querySelector("[data-testid='basics-field-errors']");
    expect(banner?.textContent).toContain(REQUIRED_COPY);
    expect(banner?.textContent).toContain(invalidCopy);
    expect(banner?.textContent).not.toContain("basics.location");
    const links = banner?.querySelectorAll("a") ?? [];
    expect(links).toHaveLength(1);
    await act(async () => (links[0] as HTMLAnchorElement | undefined)?.click());
    expect(document.activeElement).toBe(inputOf("basics-name"));
  });

  it("makes basics read-only during slow saves to prevent revalidation from overwriting edits", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    await setInputValue(inputOf("basics-label"), "Value to save");
    await act(async () => click("basics-save"));
    await flush();
    expect(inputOf("basics-name").readOnly).toBe(true);
    expect(inputOf("basics-label").readOnly).toBe(true);
    expect(textareaOf("basics-summary").readOnly).toBe(true);
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(inputOf("basics-label").readOnly).toBe(false);
  });

  it("keeps focus on the spinning Save button and suppresses repeated submissions", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    const save = container.querySelector<HTMLButtonElement>("[data-testid='basics-save']");
    if (save === null) throw new Error("basics-save not rendered");
    save.focus();
    await act(async () => save.click());
    await flush();
    expect(save.hasAttribute("disabled")).toBe(false);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(save);
    await act(async () => save.click());
    await flush();
    expect(pending).toHaveLength(1);

    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(save.hasAttribute("aria-disabled")).toBe(false);
    expect(save.hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(save);
  });
});

describe("unsaved changes when switching entry editors", () => {
  const profile: CandidateProfile = {
    ...PROFILE,
    education: [
      { institution: "University A", provenance: "provided" },
      { institution: "University B", provenance: "provided" },
    ],
  };

  it("retains input on canceled Edit-to-Edit and Add-to-Edit switches and switches only after confirmation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await mount(<ProfileEditor profile={profile} version={1} contacts={CONTACTS} />);

    await act(async () => click("education-edit-0"));
    await setInputValue(inputOf("education-form-institution"), "University A in progress");
    await act(async () => click("education-edit-1"));
    expect(inputOf("education-form-institution").value).toBe("University A in progress");
    expect(confirm).toHaveBeenCalledOnce();

    confirm.mockReturnValue(true);
    await act(async () => click("education-edit-1"));
    expect(inputOf("education-form-institution").value).toBe("University B");

    await act(async () => click("education-form-cancel"));
    await act(async () => click("education-add"));
    await setInputValue(inputOf("education-form-institution"), "New university");
    confirm.mockReturnValue(false);
    await act(async () => click("education-edit-0"));
    expect(inputOf("education-form-institution").value).toBe("New university");

    confirm.mockRestore();
  });

  it("clears only discarded bulk skill input on explicit Close without leaving a stale dirty flag", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    await act(async () => click("skills-add"));
    await setInputValue(inputOf("skills-bulk-input"), "Skill in progress");
    expect(sectionStatus("section-skills")).toBe("編集中");
    await act(async () => click("skills-bulk-close"));
    expect(sectionStatus("section-skills")).toBe("まだ空");
  });

  it("keeps the generic editor on refusal and closes it before confirmed deletion of another row", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await mount(<ProfileEditor profile={profile} version={1} contacts={CONTACTS} />);
    await act(async () => click("education-edit-1"));
    await setInputValue(inputOf("education-form-institution"), "University B in progress");

    await act(async () => click("education-remove-0"));
    expect(pending).toHaveLength(0);
    expect(inputOf("education-form-institution").value).toBe("University B in progress");

    confirm.mockReturnValue(true);
    await act(async () => click("education-remove-0"));
    await flush();
    expect(container.querySelector("[data-testid='education-form-institution']")).toBeNull();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toMatchObject({
      _action: "delete-entry",
      section: "education",
      index: "0",
    });
    confirm.mockRestore();
  });

  it("closes the work editor and index-based state after confirming deletion of another row", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await mount(
      <ProfileEditor
        profile={{
          ...PROFILE,
          work: [
            { ...WORK_ENTRY, name: "Company A" },
            { ...WORK_ENTRY, name: "Company B", position: "Lead" },
          ],
        }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    await act(async () => click("work-edit-1"));
    await setInputValue(inputOf("work-form-name-input"), "Company B in progress");

    await act(async () => click("work-remove-0"));
    expect(pending).toHaveLength(0);
    expect(inputOf("work-form-name-input").value).toBe("Company B in progress");

    confirm.mockReturnValue(true);
    await act(async () => click("work-remove-0"));
    await flush();
    expect(container.querySelector("[data-testid='work-form-name-input']")).toBeNull();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toMatchObject({
      _action: "delete-entry",
      section: "work",
      index: "0",
    });
    confirm.mockRestore();
  });

  it("closes the skill editor after confirming deletion of another row", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await mount(
      <ProfileEditor
        profile={{
          ...PROFILE,
          skills: [
            { name: "TypeScript", provenance: "provided" },
            { name: "React", provenance: "provided" },
          ],
        }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    await act(async () => click("skills-edit-1"));
    await setInputValue(inputOf("skills-form-name-input"), "React in progress");

    // The pill uses the shared “× Remove” control, `ChipRemoveButton` (D-237), with a
    // visible word, a name that says which skill, and a coarse target.
    const remove = container.querySelector<HTMLButtonElement>("[data-testid='skills-remove-0']");
    expect(remove?.textContent).toBe("外す");
    expect(remove?.getAttribute("aria-label")).toMatch(/.を外す$/);
    expect(remove?.className.split(" ")).toContain("coarse-hit-target");

    await act(async () => click("skills-remove-0"));
    expect(pending).toHaveLength(0);
    expect(inputOf("skills-form-name-input").value).toBe("React in progress");

    confirm.mockReturnValue(true);
    await act(async () => click("skills-remove-0"));
    await flush();
    expect(container.querySelector("[data-testid='skills-form-name-input']")).toBeNull();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toMatchObject({
      _action: "delete-entry",
      section: "skills",
      index: "0",
    });
    confirm.mockRestore();
  });
});

describe("restoring focus to the opener when an editor closes", () => {
  const withEducation: CandidateProfile = {
    ...PROFILE,
    education: [{ institution: "University A", provenance: "provided" }],
  };

  /** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
  async function beat(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function pressSubmit(): Promise<HTMLElement> {
    const submit = container.querySelector<HTMLElement>("[data-testid='education-form-submit']");
    if (submit === null) throw new Error("education-form-submit not rendered");
    submit.focus();
    await act(async () => submit.click());
    return submit;
  }

  const focusedTestId = () => document.activeElement?.getAttribute("data-testid");

  it("returns to Edit on save or cancel and stays on Save after refusal", async () => {
    await mount(<ProfileEditor profile={withEducation} version={1} contacts={CONTACTS} />);
    await act(async () => click("education-edit-0"));
    const submit = await pressSubmit();
    expect(submit.getAttribute("aria-busy")).toBe("true");
    await act(async () => pending[0]?.resolve({ error: "Could not save" }));
    await flush();
    await beat();
    expect(submit.isConnected).toBe(true);
    expect(document.activeElement).toBe(submit);

    await pressSubmit();
    await act(async () => pending[1]?.resolve({ ok: true, version: 2 }));
    await flush();
    await beat();
    expect(container.querySelector("[data-testid='education-form']")).toBeNull();
    expect(focusedTestId()).toBe("education-edit-0");

    await act(async () => click("education-edit-0"));
    await act(async () => click("education-form-cancel"));
    await beat();
    expect(focusedTestId()).toBe("education-edit-0");

    // A form opened before the beat drops the closed one's return.
    await act(async () => click("education-edit-0"));
    await act(async () => click("education-form-cancel"));
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => click("education-add"));
    await beat();
    // Not the closed form's door (“Edit”): the opened form's first field.
    expect(focusedTestId()).toBe("education-form-institution");
  });

  it("focuses the school field one frame after opening Add education or Edit", async () => {
    await mount(<ProfileEditor profile={withEducation} version={1} contacts={CONTACTS} />);
    await readBeforeOverlayOpenFocus(
      () => act(async () => click("education-add")),
      () => expect(document.activeElement).toBe(document.body),
    );
    await beat();
    expect(document.activeElement).toBe(inputOf("education-form-institution"));

    await act(async () => click("education-form-cancel"));
    await beat();
    await act(async () => click("education-edit-0"));
    await beat();
    expect(document.activeElement).toBe(inputOf("education-form-institution"));
    expect(inputOf("education-form-institution").value).toBe("University A");
  });

  it("opens language suggestions with none selected and requires Down then Enter instead of plain Enter to select", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    await act(async () => click("languages-add"));
    await beat();
    const language = inputOf("languages-form-language-input");
    expect(document.activeElement).toBe(language);
    expect(
      container.querySelector("[data-testid='languages-form-language-option-0']"),
    ).not.toBeNull();
    // The field's name is read, not a row: nothing is told as selected yet.
    expect(language.hasAttribute("aria-activedescendant")).toBe(false);
    const press = (key: "Enter" | "ArrowDown") =>
      language.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    await act(async () => press("Enter"));
    expect(language.value).toBe("");
    await act(async () => press("ArrowDown"));
    await act(async () => press("Enter"));
    expect(language.value).not.toBe("");
  });

  it("returns to the add trigger when saving closes the creation form", async () => {
    await mount(<ProfileEditor profile={withEducation} version={1} contacts={CONTACTS} />);
    await act(async () => click("education-add"));
    await setInputValue(inputOf("education-form-institution"), "University B");
    await pressSubmit();
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();
    await beat();
    expect(focusedTestId()).toBe("education-add");
  });
});

describe("entry editor section status", () => {
  const withEducation: CandidateProfile = {
    ...PROFILE,
    education: [{ institution: "University A", provenance: "provided" }],
  };
  it("keeps generic entries in edit mode through saving and failure until a successful retry", async () => {
    await mount(<ProfileEditor profile={withEducation} version={1} contacts={CONTACTS} />);
    await act(async () => click("education-edit-0"));
    await setInputValue(inputOf("education-form-institution"), "University A edited");
    await act(async () => click("education-form-submit"));
    expect(sectionStatus("section-education")).toBe("編集中");

    await act(async () => pending[0]?.resolve({ error: "Could not save" }));
    await flush();
    expect(sectionStatus("section-education")).toBe("編集中");
    await act(async () => click("education-form-submit"));
    await act(async () => pending[1]?.resolve({ ok: true, version: 2 }));
    await flush();
    expect(sectionStatus("section-education")).toBe("反映済み");
  });

  it("marks both idle language selection and successful work polishing as unsaved", async () => {
    await mount(
      <ProfileEditor
        profile={{ ...PROFILE, work: [{ ...WORK_ENTRY, summary: "Saved achievement" }] }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    await act(async () => click("languages-add"));
    await act(async () => inputOf("languages-form-language-input").focus());
    await act(async () => click("languages-form-language-option-1"));
    expect(sectionStatus("section-languages")).toBe("編集中");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await act(async () => click("languages-form-cancel"));
    await act(async () => click("work-edit-0"));
    await act(async () => click("work-form-beautify"));
    await act(async () => pending[0]?.resolve({ ok: true, text: "Polished achievement" }));
    await flush();
    expect(textareaOf("work-form-summary").value).toBe("Polished achievement");
    expect(sectionStatus("section-work")).toBe("編集中");
    confirm.mockRestore();
  });
});

describe("inline introduction length checks and polishing", () => {
  it("updates the counter as typed and toggles the error, aria-invalid and save availability at the limit", async () => {
    await mount(<ProfileEditor profile={PROFILE} version={1} contacts={CONTACTS} />);
    const textarea = textareaOf("basics-summary");
    await setTextareaValue(textarea, "€".repeat(100));
    expect(container.querySelector("[data-testid='basics-summary-remaining']")?.textContent).toBe(
      `残り${BASICS_SUMMARY_MAX_LENGTH - 100}文字`,
    );

    await setTextareaValue(textarea, "€".repeat(BASICS_SUMMARY_MAX_LENGTH + 3));
    expect(container.querySelector("[data-testid='basics-summary-over']")?.textContent).toBe(
      "3文字超えています",
    );
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    const save = container.querySelector<HTMLButtonElement>("[data-testid='basics-save']");
    expect(save?.disabled).toBe(true);
    // The block is client-side only and pre-save: no POST went out.
    expect(pending).toHaveLength(0);

    await setTextareaValue(textarea, "€".repeat(BASICS_SUMMARY_MAX_LENGTH));
    expect(container.querySelector("[data-testid='basics-summary-over']")).toBeNull();
    expect(textarea.getAttribute("aria-invalid")).toBeNull();
    expect(save?.disabled).toBe(false);
  });

  it("makes the textarea read-only during polishing and replaces the value on success", async () => {
    await mount(
      <ProfileEditor
        profile={{
          ...PROFILE,
          basics: { ...PROFILE.basics, summary: "I am an engineer." },
        }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    const textarea = textareaOf("basics-summary");
    expect(textarea.readOnly).toBe(false);
    await act(async () => click("basics-summary-beautify"));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toMatchObject({
      _action: "rewrite-field",
      kind: "beautify",
      field: "basics.summary",
      text: "I am an engineer.",
    });
    expect(textarea.readOnly).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>("[data-testid='basics-save']")?.disabled,
    ).toBe(true);
    // Not the pressed hand: it sits the rewrite out without the spinner.
    expect(container.querySelector("[data-testid='basics-save']")?.hasAttribute("aria-busy")).toBe(
      false,
    );

    await act(async () => pending[0]?.resolve({ ok: true, text: "Polished introduction" }));
    await flush();
    expect(textarea.value).toBe("Polished introduction");
    expect(sectionStatus("section-basics")).toBe("編集中");
    expect(textarea.readOnly).toBe(false);
    expect(
      container.querySelector<HTMLButtonElement>("[data-testid='basics-save']")?.disabled,
    ).toBe(false);
  });
});

describe("synchronizing applied server values without a page reload", () => {
  it("R1: shows newly populated name, headline and introduction on rerender without remounting", async () => {
    await mount(
      <EditorPropsHarness
        initial={{ profile: basicsProfile({}), version: 1, contacts: CONTACTS }}
      />,
    );
    const nameInput = inputOf("basics-name");
    expect(nameInput.value).toBe("");

    await rerenderEditor({
      profile: basicsProfile({
        name: "Hana Smith",
        label: "Platform Engineer",
        summary: "An introduction.",
      }),
      version: 2,
      contacts: CONTACTS,
    });
    expect(inputOf("basics-name")).toBe(nameInput);
    expect(inputOf("basics-name").value).toBe("Hana Smith");
    expect(inputOf("basics-label").value).toBe("Platform Engineer");
    expect(textareaOf("basics-summary").value).toBe("An introduction.");
  });

  it("R2: preserves all three edits when only the version and object identity change", async () => {
    const saved = { name: "Hana Smith", label: "PM", summary: "Saved introduction" };
    await mount(
      <EditorPropsHarness
        initial={{ profile: basicsProfile({ ...saved }), version: 1, contacts: CONTACTS }}
      />,
    );
    await setInputValue(inputOf("basics-name"), "Name in progress");
    await setInputValue(inputOf("basics-label"), "Headline in progress");
    await setTextareaValue(textareaOf("basics-summary"), "Introduction in progress");

    await rerenderEditor({
      profile: basicsProfile({ ...saved }),
      version: 2,
      contacts: CONTACTS,
    });
    expect(inputOf("basics-name").value).toBe("Name in progress");
    expect(inputOf("basics-label").value).toBe("Headline in progress");
    expect(textareaOf("basics-summary").value).toBe("Introduction in progress");
  });

  it("R4: applies a changed server name even during local name editing", async () => {
    await mount(
      <EditorPropsHarness
        initial={{
          profile: basicsProfile({ name: "Hana Smith" }),
          version: 1,
          contacts: CONTACTS,
        }}
      />,
    );
    await setInputValue(inputOf("basics-name"), "Name in progress");

    await rerenderEditor({
      profile: basicsProfile({ name: "Hana Import" }),
      version: 2,
      contacts: CONTACTS,
    });
    expect(inputOf("basics-name").value).toBe("Hana Import");
  });

  it("R5: preserves edits to other fields across server changes", async () => {
    await mount(
      <EditorPropsHarness
        initial={{ profile: basicsProfile({ name: "Hana Smith" }), version: 1, contacts: CONTACTS }}
      />,
    );
    await setTextareaValue(textareaOf("basics-summary"), "Introduction in progress");

    await rerenderEditor({
      profile: basicsProfile({ name: "Imported name" }),
      version: 2,
      contacts: CONTACTS,
    });
    expect(inputOf("basics-name").value).toBe("Imported name");
    expect(textareaOf("basics-summary").value).toBe("Introduction in progress");
  });

  it("R3: prefills the entire name without splitting and replaces it only on a changed server value", async () => {
    const nameDraft = { value: "Draft Name", sourceIds: ["import-1"] };
    await mount(
      <EditorPropsHarness
        initial={{
          profile: basicsProfile({ name: "Hana Smith" }),
          version: 1,
          contacts: CONTACTS,
          nameDraft,
        }}
      />,
    );
    expect(inputOf("basics-name").value).toBe("Draft Name");

    await rerenderEditor({
      profile: basicsProfile({ name: "Hana Smith" }),
      version: 2,
      contacts: CONTACTS,
      nameDraft,
    });
    expect(inputOf("basics-name").value).toBe("Draft Name");

    await rerenderEditor({
      profile: basicsProfile({ name: "Saved Name" }),
      version: 3,
      contacts: CONTACTS,
      nameDraft,
    });
    expect(inputOf("basics-name").value).toBe("Saved Name");
  });

  it("R3b: prefills a name without spaces in the same single field", async () => {
    await mount(
      <EditorPropsHarness
        initial={{
          profile: basicsProfile({}),
          version: 1,
          contacts: CONTACTS,
          nameDraft: { value: "HanaSmith", sourceIds: ["import-1"] },
        }}
      />,
    );
    expect(inputOf("basics-name").value).toBe("HanaSmith");
  });

  it("R6: saves synchronized values without reverting to stale data", async () => {
    await mount(
      <EditorPropsHarness
        initial={{ profile: basicsProfile({ name: "Hana Smith" }), version: 1, contacts: CONTACTS }}
      />,
    );
    await rerenderEditor({
      profile: basicsProfile({ name: "Applied name" }),
      version: 2,
      contacts: CONTACTS,
    });

    await act(async () => click("basics-save"));
    expect(pending).toHaveLength(1);
    const submitted = JSON.parse(String(pending[0]?.form.basics)) as Record<string, unknown>;
    expect(submitted.name).toBe("Applied name");
    expect(pending[0]?.form.expectedVersion).toBe("2");
  });
});

describe("rejected basics saves from an outdated tab", () => {
  it("preserves edited fields, refreshes untouched fields and retries against the refreshed baseline", async () => {
    const opened = { name: "Hana Smith", label: "PM", summary: "Old introduction" };
    await mount(
      <EditorPropsHarness
        initial={{ profile: basicsProfile({ ...opened }), version: 1, contacts: CONTACTS }}
      />,
    );
    await setInputValue(inputOf("basics-label"), "Tech lead");
    await act(async () => click("basics-save"));
    expect(JSON.parse(String(pending[0]?.form.base))).toEqual(opened);
    await act(async () =>
      pending[0]?.resolve(
        data({ error: jaProfileCatalog.save.conflict, conflict: true }, { status: 409 }),
      ),
    );
    await flush();
    const reread = { name: "Hana Smith", label: "Manager", summary: "New introduction" };
    await rerenderEditor({ profile: basicsProfile({ ...reread }), version: 2, contacts: CONTACTS });
    expect(inputOf("basics-label").value).toBe("Tech lead");
    expect(textareaOf("basics-summary").value).toBe("New introduction");
    expect(container.querySelector("[data-testid='basics-error']")?.textContent).toBe(
      jaProfileCatalog.save.conflict,
    );

    await act(async () => click("basics-save"));
    expect(JSON.parse(String(pending[1]?.form.base))).toEqual(reread);
    expect(JSON.parse(String(pending[1]?.form.basics))).toEqual({
      ...reread,
      label: "Tech lead",
    });
    expect(pending[1]?.form.expectedVersion).toBe("2");
  });

  it("allows later external updates to the same field after refresh", async () => {
    await mount(
      <EditorPropsHarness
        initial={{
          profile: basicsProfile({ name: "Hana Smith", label: "PM" }),
          version: 1,
          contacts: CONTACTS,
        }}
      />,
    );
    await setInputValue(inputOf("basics-label"), "Tech lead");
    await act(async () => click("basics-save"));
    await act(async () =>
      pending[0]?.resolve(
        data({ error: jaProfileCatalog.save.conflict, conflict: true }, { status: 409 }),
      ),
    );
    await flush();
    await rerenderEditor({
      profile: basicsProfile({ name: "Hana Smith", label: "Manager" }),
      version: 2,
      contacts: CONTACTS,
    });
    expect(inputOf("basics-label").value).toBe("Tech lead");
    await rerenderEditor({
      profile: basicsProfile({ name: "Hana Smith", label: "Imported headline" }),
      version: 3,
      contacts: CONTACTS,
    });
    expect(inputOf("basics-label").value).toBe("Imported headline");
  });
});

describe("opening values sent by entry forms and sections", () => {
  const EDUCATION = {
    institution: "Minazuki Institute of Technology",
    provenance: "provided" as const,
  };

  it("sends the original snapshot on work and education edits and insert for additions", async () => {
    await mount(
      <ProfileEditor
        profile={{ ...PROFILE, work: [WORK_ENTRY], education: [EDUCATION] }}
        version={1}
        contacts={CONTACTS}
      />,
    );
    await act(async () => click("education-edit-0"));
    await act(async () => click("education-form-submit"));
    expect(pending[0]?.form.snapshot).toBe(JSON.stringify(EDUCATION));
    expect(pending[0]?.form).not.toHaveProperty("insert");
    await act(async () => pending[0]?.resolve({ ok: true, version: 2 }));
    await flush();

    await act(async () => click("work-edit-0"));
    await act(async () => click("work-form-submit"));
    expect(pending[1]?.form.snapshot).toBe(JSON.stringify(WORK_ENTRY));
    await act(async () => pending[1]?.resolve({ ok: true, version: 3 }));
    await flush();

    await act(async () => click("education-add"));
    await setInputValue(inputOf("education-form-institution"), "Aoba University");
    await act(async () => click("education-form-submit"));
    expect(pending[2]?.form.insert).toBe("1");
    expect(pending[2]?.form).not.toHaveProperty("snapshot");
  });

  it("sends the initial basics as the links section base", async () => {
    const basics = { ...PROFILE.basics, url: "https://old.example.com/" };
    await mount(<ProfileEditor profile={{ ...PROFILE, basics }} version={1} contacts={CONTACTS} />);
    await act(async () => click("links-basics-url-remove"));
    expect(JSON.parse(String(pending[0]?.form.base))).toEqual(basics);
  });
});
