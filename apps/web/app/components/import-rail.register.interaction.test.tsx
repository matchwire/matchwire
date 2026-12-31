// @vitest-environment jsdom
import { I18nextProvider } from "react-i18next";
import { act, useState } from "react";
import { expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  inputByTestId,
  pressEnter,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { IMPORT_FILE_FIELD } from "../lib/import-documents";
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

const URL = "https://import.example.com/profile";

let rerender: () => void = () => {};

function Harness() {
  const [, setTick] = useState(0);
  rerender = () => setTick((tick) => tick + 1);
  return (
    <I18nextProvider i18n={jaTestInstance()}>
      <ImportRail sources={[]} hasPending={false} storageConfigured={true} />
    </I18nextProvider>
  );
}

/** Stage one URL, submit it, then settle the register fetcher with `data`. */
async function registerWith(container: HTMLElement, data: NonNullable<Fetcher["data"]>) {
  const input = inputByTestId(container, "import-url-input");
  await setInputValue(input, URL);
  await pressEnter(input);
  expect(container.querySelector("[data-testid='import-staged']")?.textContent).toContain(URL);
  const submit = container.querySelector<HTMLButtonElement>("[data-testid='import-submit']");
  if (submit === null) throw new Error("import-submit missing");
  await act(async () => submit.click());
  expect(fetcher.submit).toHaveBeenCalledTimes(1);
  fetcher = { ...fetcher, state: "idle", data };
  await act(async () => rerender());
}

it("ImportRail clears staged URLs on successful registration", async () => {
  fetcher = { state: "idle", data: undefined, submit: vi.fn() };
  await withMountedDom(<Harness />, async (container) => {
    await registerWith(container, { ok: true, registered: 1 });
    expect(container.querySelector("[data-testid='import-staged']")).toBeNull();
  });
});

it("ImportRail keeps staged URLs on failed registration", async () => {
  fetcher = { state: "idle", data: undefined, submit: vi.fn() };
  await withMountedDom(<Harness />, async (container) => {
    await registerWith(container, { error: "import_register_failed" });
    expect(container.querySelector("[data-testid='import-staged']")?.textContent).toContain(URL);
  });
});

it("ImportRail submits URLs and pasted content without a file picker and clears them on success", async () => {
  const submit = vi.fn();
  fetcher = { state: "idle", data: undefined, submit };
  const PASTE = "Job posting text";
  function SeatlessHarness() {
    const [, setTick] = useState(0);
    rerender = () => setTick((tick) => tick + 1);
    return (
      <I18nextProvider i18n={jaTestInstance()}>
        <ImportRail
          sources={[]}
          hasPending={false}
          storageConfigured={false}
          acceptJson={false}
          allowPaste
        />
      </I18nextProvider>
    );
  }
  await withMountedDom(<SeatlessHarness />, async (container) => {
    expect(container.querySelector("[data-testid='import-dropzone']")).toBeNull();
    expect(container.querySelector("input[type='file']")).toBeNull();

    const paste = container.querySelector<HTMLTextAreaElement>(
      "[data-testid='import-paste-input']",
    );
    const pasteAdd = container.querySelector<HTMLButtonElement>("[data-testid='import-paste-add']");
    if (paste === null || pasteAdd === null) throw new Error("paste lane missing");
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(paste, PASTE);
      paste.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => pasteAdd.click());
    expect(container.querySelectorAll("[data-testid='import-staged'] li")).toHaveLength(1);

    await registerWith(container, { ok: true, registered: 2 });

    const body = submit.mock.calls[0]?.[0] as FormData;
    expect(body.getAll("url")).toEqual([URL]);
    expect(body.getAll("paste")).toEqual([PASTE]);
    expect(body.getAll(IMPORT_FILE_FIELD)).toEqual([]);
    expect(container.querySelector("[data-testid='import-staged']")).toBeNull();
    expect(inputByTestId(container, "import-url-input").value).toBe("");
    expect(paste.value).toBe("");
  });
});
