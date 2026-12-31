// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { enTestInstance } from "../i18n/test-instance";
import { IMPORT_DOCUMENT_MAX_BYTES } from "../lib/import-documents";
import { MaterialSourcePicker } from "./material-source-picker";

/**
 * The picker refuses a file in no format the registration takes, one that
 * holds no bytes, or one over the import's per-file limit, when it is picked,
 * in the import's own words, and stages nothing. Static markup cannot
 * pick a file, so this runs in jsdom, under a caller that owns the choice the
 * way the decision card does.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const SHELF = [{ id: "shelf-1", label: "resume.pdf" }];

function Host({
  shelf = SHELF,
  canUploadFile,
}: {
  shelf?: readonly { id: string; label: string }[];
  canUploadFile?: boolean;
}) {
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  return (
    <>
      <MaterialSourcePicker
        shelf={shelf}
        {...(canUploadFile !== undefined && { canUploadFile })}
        radioName="material-source"
        sourceId={sourceId}
        file={file}
        onPickSource={(picked) => {
          setSourceId(picked);
          setFile(null);
        }}
        onPickFile={(picked) => {
          setFile(picked);
          if (picked !== null) setSourceId(null);
        }}
        testIdPrefix="picker"
      />
      <output data-testid="held">{file === null ? "none" : file.name}</output>
      <output data-testid="picked">{sourceId ?? "none"}</output>
    </>
  );
}

function mount(host: Parameters<typeof Host>[0] = {}): HTMLDivElement {
  const mounted = document.createElement("div");
  container = mounted;
  document.body.appendChild(mounted);
  root = createRoot(mounted);
  act(() => {
    root?.render(
      <I18nextProvider i18n={enTestInstance()}>
        <MemoryRouter>
          <Host {...host} />
        </MemoryRouter>
      </I18nextProvider>,
    );
  });
  return mounted;
}

const find = (within: HTMLElement, testId: string) =>
  within.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

/** Pick a file the way a person does: the input holds it, then `change` fires. */
function pick(within: HTMLElement, file: File): HTMLInputElement {
  const input = find(within, "picker-file") as HTMLInputElement;
  let value = `C:\\fakepath\\${file.name}`;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  // jsdom refuses a script-set file path; the test only needs to see it emptied.
  Object.defineProperty(input, "value", {
    configurable: true,
    get: () => value,
    set: (next: string) => {
      value = next;
    },
  });
  act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  return input;
}

const sized = (name: string, bytes: number) => new File([new Uint8Array(bytes)], name);

describe("MaterialSourcePicker", () => {
  it("stages a file at exactly the limit and says nothing", () => {
    const page = mount();
    const input = pick(page, sized("at-limit.pdf", IMPORT_DOCUMENT_MAX_BYTES));

    expect(find(page, "held")?.textContent).toBe("at-limit.pdf");
    expect(find(page, "picker-staged")?.textContent).toBe("at-limit.pdf");
    expect(find(page, "picker-staged")?.classList).toContain("wrap-anywhere");
    expect(find(page, "picker-file-refused")).toBeNull();
    expect(input.value).not.toBe("");
  });

  it("refuses a file one byte over the limit in the import's words, stages nothing and empties the input", () => {
    const page = mount();
    const input = pick(page, sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1));

    const refusal = find(page, "picker-file-refused");
    expect(refusal?.textContent).toBe("The file is over the 10 MB limit: too-big.pdf");
    expect(refusal?.getAttribute("role")).toBe("alert");
    expect(refusal?.classList).toContain("wrap-anywhere");
    expect(find(page, "held")?.textContent).toBe("none");
    expect(find(page, "picker-staged")).toBeNull();
    expect(input.value).toBe("");
  });

  it("drops a file already staged when the next pick is refused", () => {
    const page = mount();
    pick(page, sized("fine.pdf", 1024));
    expect(find(page, "held")?.textContent).toBe("fine.pdf");

    pick(page, sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1));

    expect(find(page, "held")?.textContent).toBe("none");
    expect(find(page, "picker-file-refused")).not.toBeNull();
  });

  it("takes the refusal back at the next choice — a file that fits, or a shelf material", () => {
    const page = mount();
    pick(page, sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1));
    pick(page, sized("fine.pdf", 1024));
    expect(find(page, "picker-file-refused")).toBeNull();
    expect(find(page, "held")?.textContent).toBe("fine.pdf");

    pick(page, sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1));
    expect(find(page, "picker-file-refused")).not.toBeNull();
    const radio = page.querySelector<HTMLInputElement>('input[type="radio"]');
    act(() => {
      radio?.click();
    });
    expect(find(page, "picker-file-refused")).toBeNull();
  });

  it.each(["rirekisho-noext", "sakuhin.heic", "a.pdf.exe"])(
    "refuses %s for its format when it is picked, by name, stages nothing and empties the input",
    (name) => {
      const page = mount();
      const input = pick(page, sized(name, 27));

      const refusal = find(page, "picker-file-refused");
      expect(refusal?.textContent).toBe(
        `Unsupported file type: ${name}. Use .json / .pdf / .docx / .txt / .md.`,
      );
      expect(refusal?.getAttribute("role")).toBe("alert");
      expect(find(page, "held")?.textContent).toBe("none");
      expect(find(page, "picker-staged")).toBeNull();
      expect(input.value).toBe("");
    },
  );

  it("an option's label holds the touch target, and its radio does not (D-207)", () => {
    const page = mount();
    const option = find(page, "picker-option-shelf-1");

    expect(option?.tagName).toBe("LABEL");
    expect(option?.classList).toContain("coarse-hit-target");
    expect(option?.querySelector("input")?.classList).not.toContain("coarse-hit-target");
  });

  it("stages a JSON Resume by its name, whatever the case", () => {
    const page = mount();
    pick(page, sized("resume.JSON", 64));

    expect(find(page, "picker-file-refused")).toBeNull();
    expect(find(page, "held")?.textContent).toBe("resume.JSON");
  });

  it("says the format alone for a file that is both in the wrong format and over the limit", () => {
    const page = mount();
    pick(page, sized("huge.heic", IMPORT_DOCUMENT_MAX_BYTES + 1));

    expect(find(page, "picker-file-refused")?.textContent).toBe(
      "Unsupported file type: huge.heic. Use .json / .pdf / .docx / .txt / .md.",
    );
  });

  it.each(["a.txt", "a.pdf", "a.json"])(
    "refuses an empty %s when it is picked, by name, stages nothing and empties the input",
    (name) => {
      const page = mount();
      pick(page, sized("fine.pdf", 1024));
      const input = pick(page, sized(name, 0));

      const refusal = find(page, "picker-file-refused");
      expect(refusal?.textContent).toBe(`The file is empty: ${name}`);
      expect(refusal?.getAttribute("role")).toBe("alert");
      expect(find(page, "held")?.textContent).toBe("none");
      expect(find(page, "picker-staged")).toBeNull();
      expect(input.value).toBe("");
    },
  );

  it("says the format alone for an empty file in the wrong format", () => {
    const page = mount();
    pick(page, sized("a.heic", 0));

    expect(find(page, "picker-file-refused")?.textContent).toBe(
      "Unsupported file type: a.heic. Use .json / .pdf / .docx / .txt / .md.",
    );
  });

  it("stages a file of one byte and says nothing", () => {
    const page = mount();
    pick(page, sized("a.txt", 1));

    expect(find(page, "picker-file-refused")).toBeNull();
    expect(find(page, "held")?.textContent).toBe("a.txt");
  });

  it("takes an empty file's refusal back at the next choice — a file that fits, or a shelf material", () => {
    const page = mount();
    pick(page, sized("a.txt", 0));
    pick(page, sized("fine.md", 1024));
    expect(find(page, "picker-file-refused")).toBeNull();
    expect(find(page, "held")?.textContent).toBe("fine.md");

    pick(page, sized("a.txt", 0));
    expect(find(page, "picker-file-refused")).not.toBeNull();
    const radio = page.querySelector<HTMLInputElement>('input[type="radio"]');
    act(() => {
      radio?.click();
    });
    expect(find(page, "picker-file-refused")).toBeNull();
  });

  it("drops a staged file at a format refusal, and takes the refusal back at the next choice", () => {
    const page = mount();
    pick(page, sized("fine.pdf", 1024));
    pick(page, sized("sakuhin.heic", 1024));
    expect(find(page, "held")?.textContent).toBe("none");
    expect(find(page, "picker-file-refused")).not.toBeNull();

    pick(page, sized("fine.md", 1024));
    expect(find(page, "picker-file-refused")).toBeNull();
    expect(find(page, "held")?.textContent).toBe("fine.md");

    pick(page, sized("sakuhin.heic", 1024));
    expect(find(page, "picker-file-refused")).not.toBeNull();
    const radio = page.querySelector<HTMLInputElement>('input[type="radio"]');
    act(() => {
      radio?.click();
    });
    expect(find(page, "picker-file-refused")).toBeNull();
  });

  it("where a file cannot answer, draws no file input: the shelf is still picked from and the profile door takes the input's seat", () => {
    const page = mount({ canUploadFile: false });

    expect(find(page, "picker-file")).toBeNull();
    expect(page.querySelector("input[type='file']")).toBeNull();
    expect(page.textContent).not.toContain("Upload a new file to share");
    expect(page.querySelector("legend")?.textContent).toBe("Choose the material to share");
    const door = find(page, "picker-add-in-profile");
    expect(door?.textContent).toBe("Add a material by pasting text in your profile");
    expect(door?.getAttribute("href")).toBe("/profile");
    // The door stands below the choices, where the input stood.
    const option = find(page, "picker-option-shelf-1");
    expect(
      option !== null &&
        door !== null &&
        option.compareDocumentPosition(door) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    act(() => {
      option?.querySelector("input")?.click();
    });
    expect(find(page, "picked")?.textContent).toBe("shelf-1");
  });

  it("where a file cannot answer and nothing can be shared, the heading says so and promises no upload", () => {
    const page = mount({ canUploadFile: false, shelf: [] });

    expect(page.querySelector("legend")?.textContent).toBe(
      "You have no materials you can share yet.",
    );
    expect(page.textContent).not.toContain("Upload a file to share it.");
    expect(find(page, "picker-file")).toBeNull();
    expect(page.querySelectorAll("input")).toHaveLength(0);
    expect(find(page, "picker-add-in-profile")?.getAttribute("href")).toBe("/profile");
  });

  it("where a file can answer — stated or left unsaid — keeps the input and the upload heading and draws no door", () => {
    for (const canUploadFile of [true, undefined]) {
      const page = mount({ shelf: [], ...(canUploadFile !== undefined && { canUploadFile }) });
      expect(find(page, "picker-file")).not.toBeNull();
      expect(page.querySelector("legend")?.textContent).toBe(
        "You have no materials yet. Upload a file to share it.",
      );
      expect(find(page, "picker-add-in-profile")).toBeNull();
      act(() => root?.unmount());
      page.remove();
    }
  });
});
