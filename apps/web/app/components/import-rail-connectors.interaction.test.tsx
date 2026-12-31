// @vitest-environment jsdom
import { act } from "react";
import { I18nextProvider } from "react-i18next";
import { expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { IMPORT_SOURCES_MAX_PER_REQUEST } from "../lib/import-documents";
import {
  inputByTestId,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { ImportRail } from "./import-rail";
import { SENTENCE_AFTER_CLOSE_MS } from "./ui/page-settle";

/**
 * One fetcher stands in for both the register and the search fetcher: its
 * data is a search answer, which the register side reads as "no refusal".
 */
const RESULTS = Array.from({ length: 4 }, (_, index) => ({
  ref: `file-${String(index + 1)}`,
  label: `Source ${String(index + 1)}`,
}));
const fetcher = {
  state: "idle",
  data: { ok: true, results: RESULTS },
  submit: vi.fn(),
};

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useFetcher: () => fetcher,
  useRevalidator: () => ({ state: "idle", revalidate: async () => {} }),
  Link: ({ children }: { children: unknown }) => children,
}));

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

async function click(testId: string): Promise<void> {
  const node = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (node === null) throw new Error(`${testId} missing`);
  await act(async () => node.click());
}

it("stages external sources in selection order until capacity and rejects the rest", async () => {
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <ImportRail
        sources={[]}
        hasPending={false}
        storageConfigured={true}
        action="/jobs/new"
        acceptJson={false}
        defaultExpanded
        connectors={[{ provider: "google_drive", connected: true, invalid: false }]}
      />
    </I18nextProvider>,
    async (container) => {
      // Eight URLs leave two slots.
      const url = inputByTestId(container, "import-url-input");
      for (let index = 0; index < IMPORT_SOURCES_MAX_PER_REQUEST - 2; index += 1) {
        await setInputValue(url, `https://import.example.com/${String(index)}`);
        await click("import-url-add");
      }
      expect(container.querySelector("[data-testid='import-error']")).toBeNull();

      await click("connector-pick-google_drive");
      // Picked out of list order: the order of choosing is what staging follows.
      // Each result row wears the box itself and stays full width (D-276).
      for (const { ref } of RESULTS) {
        const row = document.querySelector<HTMLElement>(`[data-testid='connector-result-${ref}']`);
        if (row === null) throw new Error(`connector-result-${ref} missing`);
        expect(row.tagName).toBe("BUTTON");
        expect(row.classList.contains("coarse-hit-target")).toBe(true);
        expect(row.classList.contains("w-full")).toBe(true);
      }
      for (const ref of ["file-3", "file-1", "file-4"]) await click(`connector-result-${ref}`);
      await click("connector-add-selected");

      const picks = Array.from(
        container.querySelectorAll("[data-testid='connector-staged-pick'] > span"),
      ).map((node) => node.textContent);
      expect(picks).toEqual(["Source 3", "Source 1"]);
      expect(container.querySelectorAll("[data-testid='import-staged'] li")).toHaveLength(
        IMPORT_SOURCES_MAX_PER_REQUEST,
      );
      const banners = container.querySelectorAll("[data-testid='import-error']");
      expect(banners).toHaveLength(1);
      expect(banners[0]?.textContent).toBe("1回にまとめられるのは10件までです");
      // The refusal enters in the commit the picker closes in: it carries no
      // role until the page has settled, then is drawn once as an alert (D-442).
      expect(banners[0]?.getAttribute("role")).toBeNull();
      await act(() => new Promise((resolve) => setTimeout(resolve, SENTENCE_AFTER_CLOSE_MS + 200)));
      const announced = container.querySelectorAll("[data-testid='import-error']");
      expect(announced).toHaveLength(1);
      expect(announced[0]).not.toBe(banners[0]);
      expect(announced[0]?.getAttribute("role")).toBe("alert");

      // Removing a staged pick takes the refusal back.
      const removePick = container.querySelector<HTMLButtonElement>(
        "[data-testid='connector-staged-pick'] button",
      );
      if (removePick === null) throw new Error("staged pick remove missing");
      for (const name of ["coarse-hit-target", "shrink-0", "text-fg-muted", "hover:underline"]) {
        expect(removePick.classList.contains(name), name).toBe(true);
      }
      await act(async () => removePick.click());
      expect(container.querySelectorAll("[data-testid='connector-staged-pick']")).toHaveLength(1);
      expect(container.querySelector("[data-testid='import-error']")).toBeNull();
    },
  );
});
