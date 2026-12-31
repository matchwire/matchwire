// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { PasswordChangeForm, type PasswordChangeRefusal } from "./password-change-form";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

function mount(node: React.ReactElement): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const Stub = createRoutesStub([{ path: "/", Component: () => node }]);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

const query = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
const input = (testId: string): HTMLInputElement => {
  const element = query(testId);
  if (!(element instanceof HTMLInputElement)) throw new Error(`${testId} missing`);
  return element;
};
const typeInto = (element: HTMLInputElement, value: string): void => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = (): void => {
  act(() => {
    query("security-password-change")?.click();
  });
};
const SENTENCE = "パスワードを入力してください。";

describe("PasswordChangeForm inline and summary errors for empty submission", () => {
  it("blocks three empty fields, focuses the three-line summary and links invalid fields without native validation", () => {
    const onSubmit = vi.fn(() => true);
    mount(<PasswordChangeForm busy={false} onSubmit={onSubmit} />);
    const fields = [
      ["security-password-current", "現在のパスワード"],
      ["security-password-new", "新しいパスワード"],
      ["security-password-confirm", "新しいパスワード（確認）"],
    ] as const;
    for (const [testId] of fields) expect(input(testId).required).toBe(false);
    expect(input("security-password-current").closest("form")?.noValidate).toBe(true);

    press();

    expect(onSubmit).not.toHaveBeenCalled();
    const summary = query("security-password-error-summary");
    expect(summary).not.toBeNull();
    expect(document.activeElement).toBe(summary);
    const rows = Array.from(summary?.querySelectorAll("li") ?? []).map((li) => li.textContent);
    expect(rows).toEqual(fields.map(([, label]) => `${label}: ${SENTENCE}`));
    for (const [testId] of fields) {
      const field = input(testId);
      const error = query(`${testId}-error`);
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.textContent).toBe(SENTENCE);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
      expect(field.validationMessage).toBe("");
    }
  });

  it("reports only the empty field in both places and clears it on input", () => {
    mount(<PasswordChangeForm busy={false} />);
    typeInto(input("security-password-current"), "current pw");
    typeInto(input("security-password-confirm"), "next pw");

    press();

    const rows = Array.from(
      query("security-password-error-summary")?.querySelectorAll("li") ?? [],
    ).map((li) => li.textContent);
    expect(rows).toEqual([`新しいパスワード: ${SENTENCE}`]);
    expect(query("security-password-current-error")).toBeNull();
    expect(query("security-password-new-error")?.textContent).toBe(SENTENCE);
    expect(query("security-password-confirm-error")).toBeNull();

    typeInto(input("security-password-new"), "n");
    expect(query("security-password-new-error")).toBeNull();
  });

  it("lists only two fields without password confirmation", () => {
    mount(<PasswordChangeForm busy={false} confirmation={false} />);
    expect(query("security-password-confirm")).toBeNull();
    press();
    const rows = Array.from(
      query("security-password-error-summary")?.querySelectorAll("li") ?? [],
    ).map((li) => li.textContent);
    expect(rows).toEqual([`現在のパスワード: ${SENTENCE}`, `新しいパスワード: ${SENTENCE}`]);
    expect(query("security-password-confirm-error")).toBeNull();
  });

  it("calls the host onSubmit without errors or summary when all fields are filled", () => {
    const onSubmit = vi.fn((event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      return true;
    });
    mount(<PasswordChangeForm busy={false} onSubmit={onSubmit} />);
    typeInto(input("security-password-current"), "current pw");
    typeInto(input("security-password-new"), "next pw");
    typeInto(input("security-password-confirm"), "next pw");
    press();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(query("security-password-error-summary")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
});

describe("PasswordChangeForm field-specific action refusals", () => {
  it("shows the response under the new password and in the summary until input changes", () => {
    let arrive: (refusal: PasswordChangeRefusal | null) => void = () => undefined;
    function Host() {
      const [answer, setAnswer] = useState<{ refusal: PasswordChangeRefusal | null } | undefined>(
        undefined,
      );
      arrive = (refusal) => setAnswer({ refusal });
      return (
        <PasswordChangeForm
          busy={false}
          confirmation={false}
          answer={answer}
          refusal={answer?.refusal ?? null}
        />
      );
    }
    mount(<Host />);
    expect(query("security-password-new-error")).toBeNull();

    act(() => arrive({ field: "newPassword", error: "New message" }));

    expect(query("security-password-new-error")?.textContent).toBe("New message");
    expect(query("security-password-current-error")).toBeNull();
    const summary = query("security-password-error-summary");
    expect(summary?.textContent).toContain("新しいパスワード: New message");
    expect(document.activeElement).toBe(summary);

    typeInto(input("security-password-new"), "x");
    expect(query("security-password-new-error")).toBeNull();
  });
});
