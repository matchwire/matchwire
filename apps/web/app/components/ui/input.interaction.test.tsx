// @vitest-environment jsdom
import { act, type ReactNode, useState } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Input, Textarea } from "./input";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** `Input` as a date field. */
function DateInput({ value, onChange }: { value: string; onChange: () => void }) {
  return <Input type="date" value={value} onChange={onChange} />;
}

const reported = vi.fn();
const heardInput = vi.fn();

/** The caller's copy of the text stands beside the field, as a form's send would read it. */
function InputForm() {
  const [text, setText] = useState("5000");
  return (
    <div onInput={heardInput}>
      <Input
        value={text}
        onChange={(event) => {
          reported();
          setText(event.target.value);
        }}
      />
      <output>{text}</output>
    </div>
  );
}

function TextareaForm() {
  const [text, setText] = useState("");
  return (
    <div onInput={heardInput}>
      <Textarea
        value={text}
        onChange={(event) => {
          reported();
          setText(event.currentTarget.value);
        }}
      />
      <output>{text}</output>
    </div>
  );
}

/** Draws `node` as the server does, types into its field, and only then lets React take it over. */
function takeOver(node: ReactNode, typed?: string) {
  reported.mockClear();
  heardInput.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  container.innerHTML = renderToString(node);
  const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
  if (field === null) throw new Error("the form drew no field");
  if (typed !== undefined) field.value = typed;
  act(() => {
    root = hydrateRoot(container as HTMLDivElement, node);
  });
  return field;
}

describe("text typed before the page's code has loaded", () => {
  it.each([
    { name: "Input", form: <InputForm />, typed: "6000" },
    { name: "an Input the person emptied", form: <InputForm />, typed: "" },
    { name: "Textarea", form: <TextareaForm />, typed: "Thank you" },
  ])("$name: reaches the caller once and stays in the field", ({ form, typed }) => {
    const field = takeOver(form, typed);
    expect(container?.querySelector("output")?.textContent).toBe(typed);
    expect(reported).toHaveBeenCalledTimes(1);
    // The first key makes the field draw again.
    act(() => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(field.value).toBe(typed);
  });

  it("stays when it arrives while React is still drawing the page", () => {
    // Past React's own setter on the element, as the browser writes a typed letter.
    const type = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    // Drawn after the field, so React has already read the field's text.
    const TypedMeanwhile = () => {
      const field = container?.querySelector("input");
      if (field) type?.call(field, "6000");
      return null;
    };
    const field = takeOver(
      <>
        <InputForm />
        <TypedMeanwhile />
      </>,
    );
    expect(field.value).toBe("6000");
    expect(container?.querySelector("output")?.textContent).toBe("6000");
  });

  it.each([
    { name: "with a value", form: <InputForm /> },
    {
      name: "without a value",
      form: (
        <div onInput={heardInput}>
          <Input defaultValue="5000" />
        </div>
      ),
    },
  ])("is heard as input around a field $name, where a form marks itself as changed", ({ form }) => {
    takeOver(form, "6000");
    expect(heardInput).toHaveBeenCalledTimes(1);
  });

  // The browser holds another text than the caller's value in both, with no typing.
  it.each([
    {
      name: "a Textarea whose value has CRLF",
      tag: Textarea,
      value: "one\r\ntwo",
      held: "one\ntwo",
    },
    { name: "a date it cannot show", tag: DateInput, value: "2026-12-27T00:00:00Z", held: "" },
  ])("is not reported for an untouched field: $name", ({ tag: Field, value, held }) => {
    const field = takeOver(<Field value={value} onChange={reported} />);
    expect(field.value).toBe(held);
    expect(reported).not.toHaveBeenCalled();
  });

  it("protects saved text until the editor can receive edits", () => {
    const saved = <Textarea value="saved" onChange={reported} />;
    const before = document.createElement("div");
    before.innerHTML = renderToString(
      <>
        {saved}
        <Textarea name="note" value="saved" onChange={reported} />
        <TextareaForm />
      </>,
    );
    expect(Array.from(before.querySelectorAll("textarea"), (field) => field.readOnly)).toEqual([
      true,
      false,
      false,
    ]);
    const field = takeOver(saved);
    expect(field.readOnly).toBe(false);
    expect(field.value).toBe("saved");
    expect(reported).not.toHaveBeenCalled();
    act(() => root?.render(<Textarea readOnly value="saved" />));
    expect(field.readOnly).toBe(true);
  });
});
