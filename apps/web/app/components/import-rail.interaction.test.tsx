// @vitest-environment jsdom
import { I18nextProvider } from "react-i18next";
import { act, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  expectImeEnterContract,
  inputByTestId,
  pressEnter,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { IMPORT_DOCUMENT_MAX_BYTES, IMPORT_SOURCES_MAX_PER_REQUEST } from "../lib/import-documents";
import { ImportRail } from "./import-rail";

type Fetcher = {
  state: "idle" | "submitting" | "loading";
  data: { ok: true; registered: number } | { error: string } | undefined;
  submit: () => void;
};

let fetcher: Fetcher = { state: "idle", data: undefined, submit: vi.fn() };

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useFetcher: () => fetcher,
  useRevalidator: () => ({ state: "idle", revalidate: async () => {} }),
}));

beforeEach(() => {
  fetcher = { state: "idle", data: undefined, submit: vi.fn() };
});

const URL = "https://import.example.com/profile";

it("ImportRail adds only plain Enter and ignores all three IME variants (AC2)", async () => {
  await expectImeEnterContract({
    view: () => (
      <I18nextProvider i18n={jaTestInstance()}>
        <ImportRail sources={[]} hasPending={false} storageConfigured={true} />
      </I18nextProvider>
    ),
    inputTestId: "import-url-input",
    value: URL,
    assertBlocked: (container) =>
      expect(container.querySelector("[data-testid='import-staged']")).toBeNull(),
    assertAllowed: (container, input) => {
      expect(container.querySelectorAll("[data-testid='import-staged'] li")).toHaveLength(1);
      expect(container.querySelector("[data-testid='import-staged']")?.textContent).toContain(URL);
      expect(container.querySelector("[data-testid='import-staged'] a")).toBeNull();
      expect(input.value).toBe("");
    },
  });
});

it("ImportRail allows removal of unregistered URLs displayed as plain text", async () => {
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <ImportRail sources={[]} hasPending={false} storageConfigured={true} />
    </I18nextProvider>,
    async (container) => {
      const input = inputByTestId(container, "import-url-input");
      await setInputValue(input, URL);
      await pressEnter(input);
      const staged = container.querySelector("[data-testid='import-staged']");
      expect(staged?.textContent).toContain(URL);
      expect(staged?.querySelector("a")).toBeNull();
      const remove = staged?.querySelector<HTMLButtonElement>("button");
      if (remove === undefined || remove === null) throw new Error("staged URL remove missing");
      await act(async () => remove.click());
      expect(container.querySelector("[data-testid='import-staged']")).toBeNull();
    },
  );
});

it("ImportRail wraps registered names without clipping, extra focus stops or overlays and moves badge and delete together (D-327)", async () => {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  const label = "resume_2026_final_submission_version3_for_matchwire_agent.pdf";
  try {
    await withMountedDom(
      <I18nextProvider i18n={jaTestInstance()}>
        <ImportRail
          sources={[
            {
              id: "11111111-1111-4111-8111-111111111111",
              label,
              status: "queued",
              stage: null,
              error: null,
              draftCount: 0,
              resolvedCount: 0,
            },
          ]}
          hasPending
          storageConfigured={true}
        />
      </I18nextProvider>,
      async (container) => {
        const name = container.querySelector<HTMLElement>("[data-testid='import-row-label']");
        if (name === null) throw new Error("tray name missing");
        expect(name.textContent).toBe(label);
        // A row that moves a line: the name is capped at the row's width and
        // folds by the document's default, with no `wrap-anywhere` (D-309).
        expect(name.classList).toContain("max-w-full");
        expect(name.classList).not.toContain("wrap-anywhere");
        expect(name.classList).not.toContain("truncate");
        expect(name.hasAttribute("tabindex")).toBe(false);
        expect(container.querySelector("[data-testid='import-row'] [tabindex='0']")).toBeNull();
        // A wrapping row: the status and the remove control move whole under
        // the name when the three do not fit one line.
        const line = name.parentElement;
        expect(line?.classList).toContain("flex-wrap");
        const pair = name.nextElementSibling;
        expect(pair?.classList).toContain("shrink-0");
        expect(pair?.classList).toContain("ml-auto");
        await act(async () => {
          name.focus();
          name.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
        });
        expect(document.querySelector("[role='tooltip']")).toBeNull();
        expect(document.querySelector("[data-radix-popper-content-wrapper]")).toBeNull();
      },
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("returning focus to a cleared field after Add (D-408)", () => {
  const rail = (
    <I18nextProvider i18n={jaTestInstance()}>
      <ImportRail sources={[]} hasPending={false} storageConfigured={true} allowPaste />
    </I18nextProvider>
  );
  const staged = (container: HTMLElement) =>
    container.querySelectorAll("[data-testid='import-staged'] li").length;
  const hand = (container: HTMLElement, testId: string): HTMLButtonElement => {
    const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
    if (button === null) throw new Error(`${testId} missing`);
    return button;
  };
  const pasteField = (container: HTMLElement): HTMLTextAreaElement => {
    const field = container.querySelector<HTMLTextAreaElement>(
      "[data-testid='import-paste-input']",
    );
    if (field === null) throw new Error("import-paste-input missing");
    return field;
  };
  async function paste(container: HTMLElement, value: string): Promise<void> {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(pasteField(container), value);
      pasteField(container).dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function pressWithTheFocus(button: HTMLButtonElement): Promise<void> {
    await act(async () => {
      button.focus();
      button.click();
    });
  }

  it("stages one URL and focuses the cleared URL field", async () => {
    await withMountedDom(rail, async (container) => {
      const url = inputByTestId(container, "import-url-input");
      await setInputValue(url, URL);
      await pressWithTheFocus(hand(container, "import-url-add"));
      expect(staged(container)).toBe(1);
      expect(url.value).toBe("");
      expect(document.activeElement).toBe(url);
    });
  });

  it("stages one pasted item and focuses the cleared paste field", async () => {
    await withMountedDom(rail, async (container) => {
      await paste(container, "Pasted text");
      await pressWithTheFocus(hand(container, "import-paste-add"));
      expect(staged(container)).toBe(1);
      expect(pasteField(container).value).toBe("");
      expect(document.activeElement).toBe(pasteField(container));
    });
  });

  it("preserves focus when activating an unfocused control", async () => {
    await withMountedDom(rail, async (container) => {
      const url = inputByTestId(container, "import-url-input");
      await paste(container, "Pasted text");
      url.focus();
      await act(async () => hand(container, "import-paste-add").click());
      expect(staged(container)).toBe(1);
      expect(document.activeElement).toBe(url);
    });
  });

  it("retains button focus when a duplicate URL or the ten-item limit prevents clearing", async () => {
    await withMountedDom(rail, async (container) => {
      const url = inputByTestId(container, "import-url-input");
      const add = hand(container, "import-url-add");
      await setInputValue(url, URL);
      await pressEnter(url);
      await setInputValue(url, URL);
      await pressWithTheFocus(add);
      expect(staged(container)).toBe(1);
      expect([url.value, document.activeElement]).toEqual([URL, add]);

      for (let n = 1; n < IMPORT_SOURCES_MAX_PER_REQUEST; n += 1) {
        await setInputValue(url, `${URL}/${n}`);
        await pressEnter(url);
      }
      await setInputValue(url, `${URL}/late`);
      await pressWithTheFocus(add);
      expect(staged(container)).toBe(IMPORT_SOURCES_MAX_PER_REQUEST);
      expect([url.value, document.activeElement]).toEqual([`${URL}/late`, add]);
    });
  });
});

describe("staging refusals", () => {
  const TOO_LARGE = (name: string) => `「${name}」は大きすぎます。ファイルの上限は10MBです。`;
  const TOO_MANY = "1回にまとめられるのは10件までです";

  let rerender: () => void = () => {};

  function Rail({
    acceptJson = true,
    storageConfigured = true,
  }: {
    acceptJson?: boolean;
    storageConfigured?: boolean;
  }) {
    const [, setTick] = useState(0);
    rerender = () => setTick((tick) => tick + 1);
    return (
      <I18nextProvider i18n={jaTestInstance()}>
        <ImportRail
          sources={[]}
          hasPending={false}
          storageConfigured={storageConfigured}
          acceptJson={acceptJson}
          allowPaste
        />
      </I18nextProvider>
    );
  }

  /** A file of a stated size; only the two boundary files carry real bytes. */
  const sized = (name: string, bytes: number) => new File([new Uint8Array(bytes)], name);
  const small = (count: number, prefix = "small") =>
    Array.from({ length: count }, (_, index) => sized(`${prefix}-${String(index + 1)}.txt`, 16));

  async function pick(container: HTMLElement, files: File[]): Promise<void> {
    const input = inputByTestId(container, "import-file");
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  async function drop(container: HTMLElement, files: File[]): Promise<void> {
    const zone = container.querySelector("[data-testid='import-dropzone']");
    if (zone === null) throw new Error("import-dropzone missing");
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files } });
    await act(async () => {
      zone.dispatchEvent(event);
    });
  }

  const doors = [
    ["file selection", pick],
    ["file drop", drop],
  ] as const;
  // The two doors differ only in which event hands the files to the one
  // staging path; the drop door's own way in is A6's and A7's, so the rules
  // of that path run through the picker alone.
  const pickDoor = [doors[0]] as const;

  const staged = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("[data-testid='import-staged'] li > span")).map(
      (node) => node.textContent,
    );
  const banners = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLElement>("[data-testid='import-error']"));
  const refusalLines = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("[data-testid='import-error'] p")).map(
      (node) => node.textContent,
    );
  const submitLabel = (container: HTMLElement) =>
    container.querySelector("[data-testid='import-submit']")?.textContent;

  async function clickTestId(container: HTMLElement, testId: string): Promise<void> {
    const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
    if (button === null) throw new Error(`${testId} missing`);
    await act(async () => button.click());
  }

  async function removeFirstStaged(container: HTMLElement): Promise<void> {
    const remove = container.querySelector<HTMLButtonElement>(
      "[data-testid='import-staged'] button",
    );
    if (remove === null) throw new Error("staged remove missing");
    await act(async () => remove.click());
  }

  async function settleRegister(data: NonNullable<Fetcher["data"]>): Promise<void> {
    fetcher = { ...fetcher, state: "idle", data };
    await act(async () => rerender());
  }

  for (const [door, add] of pickDoor) {
    it(`${door}: stages exactly 10 MiB and rejects files one byte over by name (A1/A2)`, async () => {
      await withMountedDom(<Rail />, async (container) => {
        await add(container, [sized("at-limit.pdf", IMPORT_DOCUMENT_MAX_BYTES)]);
        expect(staged(container)).toEqual(["at-limit.pdf"]);
        expect(banners(container)).toHaveLength(0);
        const before = submitLabel(container);

        await add(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);
        expect(staged(container)).toEqual(["at-limit.pdf"]);
        expect(refusalLines(container)).toEqual([TOO_LARGE("too-big.pdf")]);
        expect(submitLabel(container)).toBe(before);
      });
    });

    it(`${door}: stages the first ten of twelve items and rejects both the excess and a later addition (A3)`, async () => {
      await withMountedDom(<Rail />, async (container) => {
        const twelve = small(IMPORT_SOURCES_MAX_PER_REQUEST + 2);
        await add(container, twelve);
        expect(staged(container)).toEqual(
          twelve.slice(0, IMPORT_SOURCES_MAX_PER_REQUEST).map((file) => file.name),
        );
        expect(refusalLines(container)).toEqual([TOO_MANY]);

        await add(container, small(1, "late"));
        expect(staged(container)).toHaveLength(IMPORT_SOURCES_MAX_PER_REQUEST);
        expect(staged(container)).not.toContain("late-1.txt");
        expect(refusalLines(container)).toEqual([TOO_MANY]);
      });
    });
  }

  it("rejects URL and paste additions after ten items without clearing the input (A4)", async () => {
    await withMountedDom(<Rail />, async (container) => {
      await pick(container, small(IMPORT_SOURCES_MAX_PER_REQUEST));
      expect(banners(container)).toHaveLength(0);

      const url = inputByTestId(container, "import-url-input");
      await setInputValue(url, URL);
      await clickTestId(container, "import-url-add");
      expect(staged(container)).toHaveLength(IMPORT_SOURCES_MAX_PER_REQUEST);
      expect(url.value).toBe(URL);
      expect(refusalLines(container)).toEqual([TOO_MANY]);

      // Freeing a slot clears the refusal (A8), so the paste lane's own refusal is its own.
      await removeFirstStaged(container);
      expect(banners(container)).toHaveLength(0);
      await pick(container, small(1, "refill"));
      expect(banners(container)).toHaveLength(0);

      const paste = container.querySelector<HTMLTextAreaElement>(
        "[data-testid='import-paste-input']",
      );
      if (paste === null) throw new Error("import-paste-input missing");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(paste, "Pasted text");
        paste.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await clickTestId(container, "import-paste-add");
      expect(staged(container)).toHaveLength(IMPORT_SOURCES_MAX_PER_REQUEST);
      expect(paste.value).toBe("Pasted text");
      expect(refusalLines(container)).toEqual([TOO_MANY]);
    });
  });

  for (const [door, add] of doors) {
    it(`${door}: names and rejects empty files while staging valid companions`, async () => {
      await withMountedDom(<Rail />, async (container) => {
        await add(container, [sized("empty.pdf", 0), sized("fine.txt", 1)]);
        expect(staged(container)).toEqual(["fine.txt"]);
        expect(banners(container)).toHaveLength(1);
        expect(refusalLines(container)).toEqual(["「empty.pdf」は空のファイルです"]);
      });
    });
  }

  it("lists every refusal on its own line in one banner (A7)", async () => {
    await withMountedDom(<Rail />, async (container) => {
      await pick(container, [
        sized("big-a.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1),
        sized("fine.txt", 16),
        sized("big-b.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1),
      ]);
      expect(staged(container)).toEqual(["fine.txt"]);
      expect(banners(container)).toHaveLength(1);
      expect(refusalLines(container)).toEqual([TOO_LARGE("big-a.pdf"), TOO_LARGE("big-b.pdf")]);
    });
  });

  it("clears refusals on successful staging, removal or submission (A8)", async () => {
    await withMountedDom(<Rail />, async (container) => {
      const refuse = () => pick(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);

      await refuse();
      expect(banners(container)).toHaveLength(1);
      await pick(container, small(1));
      expect(banners(container)).toHaveLength(0);

      await refuse();
      expect(banners(container)).toHaveLength(1);
      await removeFirstStaged(container);
      expect(banners(container)).toHaveLength(0);

      await pick(container, small(1));
      await refuse();
      expect(banners(container)).toHaveLength(1);
      await clickTestId(container, "import-submit");
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
      expect(banners(container)).toHaveLength(0);
    });
  });

  it("sends file names in a separate field instead of multipart headers", async () => {
    const names = ["tail\\.md", "a\\\\b.pdf", 'q"\\.pdf', "bell\u0007.txt"];
    await withMountedDom(<Rail />, async (container) => {
      await pick(
        container,
        names.map((name) => sized(name, 16)),
      );
      expect(staged(container)).toEqual(names);
      await clickTestId(container, "import-submit");
      const [sent] = vi.mocked(fetcher.submit as (form: FormData) => void).mock.calls[0] ?? [];
      if (!(sent instanceof FormData)) throw new Error("no form was submitted");
      expect(sent.getAll("file").map((file) => (file as File).name)).toEqual([
        "f0",
        "f1",
        "f2",
        "f3",
      ]);
      expect(sent.getAll("file").map((file) => (file as File).size)).toEqual([16, 16, 16, 16]);
      expect(JSON.parse(String(sent.get("fileNames")))).toEqual(names);
      expect(sent.getAll("fileNames")).toHaveLength(1);
    });
  });

  it("clears refusals when removing URL and pasted rows (A8)", async () => {
    await withMountedDom(<Rail />, async (container) => {
      const refuse = () => pick(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);

      const url = inputByTestId(container, "import-url-input");
      await setInputValue(url, URL);
      await clickTestId(container, "import-url-add");
      await refuse();
      expect(banners(container)).toHaveLength(1);
      await removeFirstStaged(container);
      expect(staged(container)).toEqual([]);
      expect(banners(container)).toHaveLength(0);

      const paste = container.querySelector<HTMLTextAreaElement>(
        "[data-testid='import-paste-input']",
      );
      if (paste === null) throw new Error("import-paste-input missing");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(paste, "Pasted text");
        paste.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await clickTestId(container, "import-paste-add");
      await refuse();
      expect(banners(container)).toHaveLength(1);
      await removeFirstStaged(container);
      expect(staged(container)).toEqual([]);
      expect(banners(container)).toHaveLength(0);
    });
  });

  it("adds coarse-hit-target and shrink-0 to file, URL and paste removal without visual changes (D-276)", async () => {
    await withMountedDom(<Rail />, async (container) => {
      await pick(container, small(1));
      await setInputValue(inputByTestId(container, "import-url-input"), URL);
      await clickTestId(container, "import-url-add");
      const paste = container.querySelector<HTMLTextAreaElement>(
        "[data-testid='import-paste-input']",
      );
      if (paste === null) throw new Error("import-paste-input missing");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(paste, "Pasted text");
        paste.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await clickTestId(container, "import-paste-add");

      const removes = Array.from(
        container.querySelectorAll<HTMLButtonElement>("[data-testid='import-staged'] li > button"),
      );
      expect(removes.map((button) => button.textContent)).toEqual(["削除", "削除", "削除"]);
      for (const button of removes) {
        for (const name of [
          "coarse-hit-target",
          "shrink-0",
          "text-fg-muted",
          "text-meta",
          "hover:underline",
        ]) {
          expect(button.classList.contains(name), name).toBe(true);
        }
      }
    });
  });

  it("replaces stale server errors with staging errors and then fresh server feedback in one banner (A9)", async () => {
    await withMountedDom(<Rail />, async (container) => {
      await pick(container, small(1));
      await clickTestId(container, "import-submit");
      await settleRegister({ error: "Server rejection 1" });
      expect(banners(container).map((node) => node.textContent)).toEqual(["Server rejection 1"]);
      // Both faces of the banner break a name with no break in it.
      expect(banners(container)[0]?.classList).toContain("wrap-anywhere");

      await pick(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);
      expect(banners(container)).toHaveLength(1);
      expect(refusalLines(container)).toEqual([TOO_LARGE("too-big.pdf")]);
      expect(banners(container)[0]?.classList).toContain("wrap-anywhere");

      // The replaced server answer stays replaced once the staging refusal clears.
      await pick(container, small(1, "next"));
      expect(banners(container)).toHaveLength(0);

      await pick(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);
      await settleRegister({ error: "Server rejection 2" });
      expect(banners(container).map((node) => node.textContent)).toEqual(["Server rejection 2"]);
    });
  });

  it("preserves staged files, URLs, pasted text and button count after oversized bulk import rejection", async () => {
    await withMountedDom(<Rail />, async (container) => {
      await pick(container, small(2));
      await setInputValue(inputByTestId(container, "import-url-input"), URL);
      await clickTestId(container, "import-url-add");
      const paste = container.querySelector<HTMLTextAreaElement>(
        "[data-testid='import-paste-input']",
      );
      if (paste === null) throw new Error("import-paste-input missing");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(paste, "Pasted text");
        paste.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await clickTestId(container, "import-paste-add");
      const stagedBefore = container.querySelector("[data-testid='import-staged']")?.textContent;
      const labelBefore = submitLabel(container);
      expect(staged(container)).toHaveLength(4);

      await clickTestId(container, "import-submit");
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
      // The route's `clientAction` answers the 413 into the rail's fetcher.
      await settleRegister({ transportFailed: true, tooLarge: true } as never);
      expect(container.querySelector("[data-testid='import-staged']")?.textContent).toBe(
        stagedBefore,
      );
      expect(staged(container)).toHaveLength(4);
      expect(submitLabel(container)).toBe(labelBefore);
      // The page's Banner says it (`useSendFailed`); the rail adds no refusal of its own.
      expect(banners(container)).toHaveLength(0);
    });
  });

  it("keeps focus and issues a fresh alert even for identical consecutive refusals (A10)", async () => {
    await withMountedDom(<Rail />, async (container) => {
      const url = inputByTestId(container, "import-url-input");
      url.focus();
      expect(document.activeElement).toBe(url);

      await pick(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);
      const first = banners(container)[0];
      expect(first?.getAttribute("role")).toBe("alert");
      expect(document.activeElement).toBe(url);

      await pick(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);
      const second = banners(container)[0];
      expect(second?.getAttribute("role")).toBe("alert");
      expect(second).not.toBe(first);
      expect(document.activeElement).toBe(url);
    });
  });

  describe("format refusals", () => {
    const UNSUPPORTED = (formats: string, name: string) =>
      `「${name}」は対応していないファイル形式です。使える形式は${formats}です。`;
    const FIVE = ".json / .pdf / .docx / .txt / .md";
    const FOUR = ".pdf / .docx / .txt / .md";

    for (const [door, add] of pickDoor) {
      it(`${door}: rejects documents for candidates without storage and lists only .json (A5)`, async () => {
        await withMountedDom(<Rail storageConfigured={false} />, async (container) => {
          await add(container, [sized("keireki.pdf", 16)]);
          expect(staged(container)).toEqual([]);
          expect(refusalLines(container)).toEqual([UNSUPPORTED(".json", "keireki.pdf")]);
          expect(
            container.querySelector<HTMLButtonElement>("[data-testid='import-submit']")?.disabled,
          ).toBe(true);

          await add(container, [sized("keireki.pdf", 16), sized("resume.json", 16)]);
          expect(staged(container)).toEqual(["resume.json"]);
          expect(refusalLines(container)).toEqual([UNSUPPORTED(".json", "keireki.pdf")]);
        });
      });
    }

    for (const [door, add] of doors) {
      it(`${door}: rejects JSON Resume for companies with storage and lists four document formats (A5)`, async () => {
        await withMountedDom(<Rail acceptJson={false} />, async (container) => {
          await add(container, [sized("resume.json", 16), sized("deck.pdf", 16)]);
          expect(staged(container)).toEqual(["deck.pdf"]);
          expect(refusalLines(container)).toEqual([UNSUPPORTED(FOUR, "resume.json")]);
        });
      });
    }

    it("replaces the banner on wholly invalid drops and preserves it for drags without files (A6)", async () => {
      await withMountedDom(<Rail />, async (container) => {
        await pick(container, [sized("too-big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)]);
        expect(refusalLines(container)).toEqual([TOO_LARGE("too-big.pdf")]);

        await drop(container, [sized("empty.heic", 0)]);
        expect(banners(container)).toHaveLength(1);
        expect(refusalLines(container)).toEqual([UNSUPPORTED(FIVE, "empty.heic")]);

        const shown = banners(container)[0];
        await drop(container, []);
        expect(banners(container)[0]).toBe(shown);
        expect(refusalLines(container)).toEqual([UNSUPPORTED(FIVE, "empty.heic")]);
      });
    });

    it("alerts without moving focus and clears format errors on successful staging, removal or submission (A6)", async () => {
      await withMountedDom(<Rail />, async (container) => {
        const url = inputByTestId(container, "import-url-input");
        url.focus();
        const refuse = () => drop(container, [sized("photo.png", 16)]);

        await refuse();
        expect(banners(container)[0]?.getAttribute("role")).toBe("alert");
        expect(document.activeElement).toBe(url);
        await pick(container, small(1));
        expect(banners(container)).toHaveLength(0);

        await refuse();
        expect(banners(container)).toHaveLength(1);
        await removeFirstStaged(container);
        expect(banners(container)).toHaveLength(0);

        await pick(container, small(1));
        await refuse();
        expect(banners(container)).toHaveLength(1);
        await clickTestId(container, "import-submit");
        expect(banners(container)).toHaveLength(0);
      });
    });

    it("excludes files rejected by format from the request body (A7)", async () => {
      await withMountedDom(<Rail />, async (container) => {
        await drop(container, [sized("photo.png", 16), sized("memo.txt", 16)]);
        await pick(container, [sized("README", 16)]);
        await clickTestId(container, "import-submit");
        const [sent] = vi.mocked(fetcher.submit as (form: FormData) => void).mock.calls[0] ?? [];
        if (!(sent instanceof FormData)) throw new Error("no form was submitted");
        expect(sent.getAll("file")).toHaveLength(1);
        expect(JSON.parse(String(sent.get("fileNames")))).toEqual(["memo.txt"]);
      });
    });
  });
});
