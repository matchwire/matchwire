// @vitest-environment jsdom
import { I18nextProvider } from "react-i18next";
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaConditions from "../locales/ja/conditions.json";
import {
  expectImeEnterContract,
  inputByTestId,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { steppedSends, steppedSubmit } from "../testing/stepped-fetcher";
import { toast } from "./ui/toast";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import type { PrivateConditionRowView } from "../private-conditions.server";
import { PrivateConditionsSettings } from "./private-conditions-settings";

// Each fetcher's submit stays out until the test answers it, so a press can
// be made while an answer is awaited.
vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useFetcher: (await import("../testing/stepped-fetcher")).useSteppedFetcher,
}));
vi.mock("./ui/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ui/toast")>()),
  toast: vi.fn(),
}));
const submit = steppedSubmit;

const view = (rows: readonly PrivateConditionRowView[] = []) => (
  <I18nextProvider i18n={jaTestInstance()}>
    <PrivateConditionsSettings rows={rows} />
  </I18nextProvider>
);

const AUTO_ROW: PrivateConditionRowView = {
  id: "row-auto",
  text: "Decline jobs without full remote work",
  classification: "auto",
  enabled: true,
};

const SUBJECTIVE_ROW: PrivateConditionRowView = {
  id: "row-subjective",
  text: "Prefer a good company culture",
  classification: "subjective",
  enabled: true,
};

it("ignores three IME sequences and adds only on plain Enter (AC1)", async () => {
  await expectImeEnterContract({
    view: () => view(),
    inputTestId: "private-conditions-input",
    value: "Fully remote required",
    reset: () => submit.mockClear(),
    assertBlocked: () => expect(submit).not.toHaveBeenCalled(),
    assertAllowed: () => {
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[0]).toEqual({
        _action: "add-private-condition",
        input: "Fully remote required",
      });
    },
  });
});

it("shows a switch without notes on automatic rows and a tag and category note instead on excluded rows (AC3/AC4)", async () => {
  await withMountedDom(view([AUTO_ROW, SUBJECTIVE_ROW]), async (container) => {
    const rows = Array.from(container.querySelectorAll("[data-testid='private-condition-row']"));
    expect(rows).toHaveLength(2);
    const [autoRow, subjectiveRow] = rows;

    // Automatic mode shows an enabled switch and outlined Delete button without a tag or note.
    expect(autoRow?.querySelector("[role='switch']")?.getAttribute("aria-checked")).toBe("true");
    expect(autoRow?.querySelector("[data-testid='private-condition-excluded-tag']")).toBeNull();
    expect(autoRow?.querySelector("[data-testid='private-condition-note']")).toBeNull();
    const deleteButton = autoRow?.querySelector("[data-testid='private-condition-delete']");
    expect(deleteButton?.textContent).toBe("削除");
    // The row lays the text, switch and delete button on one vertically centered line.
    expect(autoRow?.querySelector("div")?.className).toContain("items-center");

    // Out of scope shows a tag and one fixed note without a switch.
    expect(subjectiveRow?.querySelector("[role='switch']")).toBeNull();
    expect(
      subjectiveRow?.querySelector("[data-testid='private-condition-excluded-tag']")?.textContent,
    ).toBe("自動処理の対象外");
    expect(
      subjectiveRow?.querySelector("[data-testid='private-condition-note']")?.textContent,
    ).toBe("好みの評価のため、自動処理には使えません。");
  });
});

it("uses fg-muted on exclusion notes and fg-faint on paused rows (D-206)", async () => {
  await withMountedDom(
    view([{ ...AUTO_ROW, enabled: false }, SUBJECTIVE_ROW]),
    async (container) => {
      const rows = Array.from(container.querySelectorAll("[data-testid='private-condition-row']"));
      const [pausedRow, subjectiveRow] = rows;
      expect(subjectiveRow?.innerHTML).not.toContain("text-fg-faint");
      expect(
        subjectiveRow?.querySelector("[data-testid='private-condition-note']")?.className,
      ).toContain("text-fg-muted");
      // The paused row's body keeps the faint of paper.
      expect(
        pausedRow?.querySelector("[data-testid='private-condition-text']")?.className,
      ).toContain("text-fg-faint");
    },
  );
});

it("uses 192px as a wrapping basis without imposing a minimum on active or paused rows", async () => {
  await withMountedDom(
    view([AUTO_ROW, { ...AUTO_ROW, id: "row-auto-paused", enabled: false }]),
    async (container) => {
      const texts = Array.from(
        container.querySelectorAll("[data-testid='private-condition-text']"),
      );
      expect(texts).toHaveLength(2);
      for (const text of texts) {
        const classes = text.className.split(/\s+/);
        expect(classes).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "basis-48"]));
        expect(classes).not.toContain("min-w-48");
      }
    },
  );
});

it("dims inactive automatic rows and exposes aria-checked=false (AC3)", async () => {
  await withMountedDom(view([{ ...AUTO_ROW, enabled: false }]), async (container) => {
    const row = container.querySelector("[data-testid='private-condition-row']");
    expect(row?.querySelector("[role='switch']")?.getAttribute("aria-checked")).toBe("false");
    expect(row?.querySelector("[data-testid='private-condition-text']")?.className).toContain(
      "text-fg-faint",
    );
  });
});

it("matches the four Japanese notes to approved wording (AC5)", async () => {
  expect(jaConditions.private.note).toEqual({
    ambiguous:
      "値を特定できないため、いまは自動処理に使えません。「年収900万円以上なら可」のように数字や項目を具体的に書くと、自動処理できる場合があります。",
    protected: "人の属性に関する内容のため、条件としては扱えません。",
    subjective: "好みの評価のため、自動処理には使えません。",
    unsupported: "未対応の項目があるため、いまは自動処理に使えません。",
  });
  expect(jaConditions.private.heading).toBe("非公開の条件");
  expect(jaConditions.private.description).toBe("内容は相手企業には共有されません。");
  expect(jaConditions.private.excludedTag).toBe("自動処理の対象外");
});

it("shows an example placeholder when empty without changing aria-label or aria-describedby", async () => {
  await withMountedDom(view(), async (container) => {
    const input = inputByTestId(container, "private-conditions-input");
    expect(input.getAttribute("placeholder")).toBe("東京都内であれば毎日出社で構わない");
    expect(input.getAttribute("aria-label")).toBe("条件を追加");
    expect(input.getAttribute("aria-describedby")).toBe("private-conditions-remaining");
  });
});

it("counts remaining characters for the longest fragment with summaryRemaining and blocks oversized additions (AC1)", async () => {
  submit.mockClear();
  await withMountedDom(view(), async (container) => {
    const input = inputByTestId(container, "private-conditions-input");
    await setInputValue(input, "Short rule");
    const remaining = container.querySelector("[data-testid='private-conditions-remaining']");
    expect(remaining?.textContent).toBe(`残り${256 - "Short rule".length}文字`);

    // Only an overlong sentence segment triggers the warning and disables Add.
    await setInputValue(input, `${"€".repeat(257)}。Short`);
    expect(remaining?.textContent).toBe("1文字超えています");
    const add = container.querySelector("[data-testid='private-conditions-add']");
    expect(add?.hasAttribute("disabled")).toBe(true);
  });
});

it("sends the row ID for removal and the inverse value for toggles", async () => {
  submit.mockClear();
  await withMountedDom(view([AUTO_ROW]), async (container) => {
    (
      container.querySelector("[data-testid='private-condition-delete']") as HTMLButtonElement
    ).click();
    expect(submit.mock.calls[0]?.[0]).toEqual({
      _action: "delete-private-condition",
      rowId: "row-auto",
    });
    (container.querySelector("[role='switch']") as HTMLButtonElement).click();
    expect(submit.mock.calls[1]?.[0]).toEqual({
      _action: "toggle-private-condition",
      rowId: "row-auto",
      enabled: "0",
    });
  });
});

beforeEach(() => {
  steppedSends.length = 0;
  steppedSubmit.mockClear();
  vi.mocked(toast).mockClear();
});

const deleteSends = () =>
  steppedSends.filter((send) => send.payload._action === "delete-private-condition");
const rowTexts = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-testid='private-condition-text']")).map(
    (node) => node.textContent,
  );
const deleteButtonOf = (container: HTMLElement, text: string): HTMLButtonElement => {
  const row = Array.from(container.querySelectorAll("[data-testid='private-condition-row']")).find(
    (node) => node.querySelector("[data-testid='private-condition-text']")?.textContent === text,
  );
  const button = row?.querySelector<HTMLButtonElement>("[data-testid='private-condition-delete']");
  if (button === undefined || button === null) throw new Error(`delete of ${text} missing`);
  return button;
};
const press = async (button: HTMLButtonElement) => {
  await act(async () => button.click());
};
const toastCalls = () => vi.mocked(toast).mock.calls.map(([options]) => options);
const DELETED_OK = () => ({ ok: true, saved: "x", snapshot: { text: "snapshot" } });

it("hides another deleted row immediately and queues its ID after the first response while keeping removal enabled", async () => {
  await withMountedDom(view([AUTO_ROW, SUBJECTIVE_ROW]), async (container) => {
    await press(deleteButtonOf(container, AUTO_ROW.text));
    expect(deleteSends().map((send) => send.payload.rowId)).toEqual([AUTO_ROW.id]);

    const second = deleteButtonOf(container, SUBJECTIVE_ROW.text);
    // The answer is still out, and the next row's delete keeps its pressable face.
    expect(second.hasAttribute("disabled")).toBe(false);
    expect(second.hasAttribute("aria-busy")).toBe(false);
    await press(second);
    expect(rowTexts(container)).toEqual([]);
    expect(deleteSends()).toHaveLength(1);

    // The answer is in, but the page's read after it is still out: the next delete waits for that too.
    await deleteSends()[0]?.load(DELETED_OK());
    expect(deleteSends()).toHaveLength(1);
    await deleteSends()[0]?.settle();
    expect(deleteSends().map((send) => send.payload.rowId)).toEqual([
      AUTO_ROW.id,
      SUBJECTIVE_ROW.id,
    ]);
    await deleteSends()[1]?.answer(DELETED_OK());
    expect(toastCalls().map((options) => options.title)).toEqual([
      `「${AUTO_ROW.text}」を削除しました`,
      `「${SUBJECTIVE_ROW.text}」を削除しました`,
    ]);
    expect(toastCalls().every((options) => options.action !== undefined)).toBe(true);
  });
});

it("restores all hidden rows on first deletion refusal, cancels pending deletions and shows one error toast", async () => {
  await withMountedDom(view([AUTO_ROW, SUBJECTIVE_ROW]), async (container) => {
    await press(deleteButtonOf(container, AUTO_ROW.text));
    await press(deleteButtonOf(container, SUBJECTIVE_ROW.text));
    expect(rowTexts(container)).toEqual([]);

    await deleteSends()[0]?.answer({ error: "refused" });
    expect(deleteSends()).toHaveLength(1);
    expect(rowTexts(container)).toEqual([AUTO_ROW.text, SUBJECTIVE_ROW.text]);
    expect(toastCalls()).toEqual([
      { title: "削除できませんでした。ページを再読み込みしてください。", variant: "error" },
    ]);
  });
});

it("focuses the named conditions region after keyboard deletion removes the row (D-376)", async () => {
  await withMountedDom(view([AUTO_ROW, SUBJECTIVE_ROW]), async (container) => {
    const button = deleteButtonOf(container, AUTO_ROW.text);
    button.focus();
    await press(button);
    await settleOverlayOpenFocus();
    const section = container.querySelector<HTMLElement>(
      "[data-testid='conditions-section-private']",
    );
    expect(document.activeElement).toBe(section);
    expect(section?.hasAttribute("data-list-frame")).toBe(true);
    const headingId = section?.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(headingId)?.textContent).toBe("非公開の条件");
  });
});
