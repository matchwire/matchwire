// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { unpressable } from "./unpressable";

function seat<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string>,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  document.body.append(element);
  return element;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("unpressable", () => {
  it("reads the native attribute on any control", () => {
    expect(unpressable(seat("input", { disabled: "" }))).toBe(true);
    expect(unpressable(seat("button", { disabled: "" }))).toBe(true);
    expect(unpressable(seat("input", {}))).toBe(false);
  });

  it("reads aria-disabled on a button only with aria-busy", () => {
    expect(unpressable(seat("button", { "aria-disabled": "true", "aria-busy": "true" }))).toBe(
      true,
    );
    expect(unpressable(seat("button", { "aria-disabled": "true" }))).toBe(false);
  });

  it("reads aria-disabled on a field only while it holds the focus, a text field only read-only", () => {
    const field = seat("input", { "aria-disabled": "true", readonly: "" });
    expect(unpressable(field)).toBe(false);
    field.focus();
    expect(unpressable(field)).toBe(true);
    field.blur();
    expect(unpressable(field)).toBe(false);

    const writable = seat("input", { "aria-disabled": "true" });
    writable.focus();
    expect(unpressable(writable)).toBe(false);

    const select = seat("select", { "aria-disabled": "true" });
    expect(unpressable(select)).toBe(false);
    select.focus();
    expect(unpressable(select)).toBe(true);
  });

  it("does not read aria-disabled on any other element", () => {
    const area = seat("textarea", { "aria-disabled": "true", readonly: "" });
    area.focus();
    expect(unpressable(area)).toBe(false);
  });
});
