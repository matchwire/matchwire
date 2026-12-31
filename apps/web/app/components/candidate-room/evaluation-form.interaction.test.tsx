// @vitest-environment jsdom
import type { CandidateEvaluation } from "@matchwire/schema";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { RoomEvaluationForm } from "./evaluation-form";
import { type RoomFormEnv, RoomFormEnvProvider } from "./form-env";

/**
 * The room's quick evaluation form holds the fields it shows and the opened
 * values it posts at one read. Another reread of the room moves neither; this
 * form's own save coming back with a new read moves both to the saved
 * evaluation, except a field the person went on editing while the save was
 * in flight.
 */

/** A host Form that never sends: the test plays the fetcher through the env. */
const PlainForm = ((props: ComponentProps<"form">) => (
  <form
    {...props}
    onSubmit={(event) => {
      event.preventDefault();
      props.onSubmit?.(event);
    }}
  />
)) as unknown as RoomFormEnv["Form"];

const at = "2026-07-16T00:00:00.000Z";
const opened: CandidateEvaluation = { grade: "B", note: "Initial note", updatedAt: at };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function draw(
  evaluation: CandidateEvaluation | null,
  env: Pick<RoomFormEnv, "sending" | "answer"> = { sending: null },
): void {
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RoomFormEnvProvider value={{ Form: PlainForm, ...env }}>
          <RoomEvaluationForm evaluation={evaluation} />
        </RoomFormEnvProvider>
      </I18nextProvider>,
    );
  });
}

function shownGrade(): string | null {
  return (
    container.querySelector<HTMLInputElement>('input[type="radio"][name="grade"]:checked')?.value ??
    null
  );
}
function note(): HTMLTextAreaElement {
  const element = container.querySelector<HTMLTextAreaElement>('textarea[name="note"]');
  if (element === null) throw new Error("note field missing");
  return element;
}
function hidden(name: string): string | undefined {
  return container.querySelector<HTMLInputElement>(`input[type="hidden"][name="${name}"]`)?.value;
}
function pick(grade: string): void {
  const radio = container.querySelector<HTMLInputElement>(
    `input[type="radio"][name="grade"][value="${grade}"]`,
  );
  if (radio === null) throw new Error("grade radio missing");
  act(() => radio.click());
}
function type(text: string): void {
  act(() => {
    note().value = text;
    note().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function submit(): void {
  const form = container.querySelector("form");
  if (form === null) throw new Error("form missing");
  act(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}
/** Play one save through the env: in flight, then idle with the answer and the reread. */
function saveLands(evaluation: CandidateEvaluation | null, answer: unknown, during?: () => void) {
  submit();
  draw(opened, { sending: "save-evaluation" });
  during?.();
  draw(evaluation, { sending: null, answer });
}
function expectNothingMoved(shownNote: string): void {
  expect(shownGrade()).toBe("B");
  expect(note().value).toBe(shownNote);
  expect(hidden("openedGrade")).toBe("B");
  expect(hidden("openedNote")).toBe("Initial note");
}

describe("RoomEvaluationForm", () => {
  it("another reread of the room moves neither the visible fields nor the opened values", () => {
    draw(opened);
    expect(shownGrade()).toBe("B");
    draw({ grade: "S", note: "Another person's note", updatedAt: at });
    // Another hand in flight and back, with its own answer, is still not this form's save.
    draw({ grade: "S", note: "Another person's note", updatedAt: at }, { sending: "star" });
    draw(
      { grade: "S", note: "Another person's note", updatedAt: at },
      { sending: null, answer: { ok: true } },
    );
    expect(shownGrade()).toBe("B");
    expect(note().value).toBe("Initial note");
    expect(hidden("openedGrade")).toBe("B");
    expect(hidden("openedNote")).toBe("Initial note");
  });

  it("after its own save lands, the untouched grade shows what someone else saved and the opened values follow", () => {
    draw(opened);
    type("Revised note");
    saveLands({ grade: "S", note: "Revised note", updatedAt: at }, { ok: true });
    expect(shownGrade()).toBe("S");
    expect(note().value).toBe("Revised note");
    expect(hidden("openedGrade")).toBe("S");
    expect(hidden("openedNote")).toBe("Revised note");
  });

  it("after its own save lands, the untouched comment shows what someone else saved", () => {
    draw(opened);
    pick("A");
    saveLands({ grade: "A", note: "Another person's note", updatedAt: at }, { ok: true });
    expect(shownGrade()).toBe("A");
    expect(note().value).toBe("Another person's note");
    expect(hidden("openedGrade")).toBe("A");
    expect(hidden("openedNote")).toBe("Another person's note");
  });

  it("keeps what the person went on typing or picking while the save was in flight", () => {
    draw(opened);
    type("Revised note");
    saveLands({ grade: "S", note: "Revised note", updatedAt: at }, { ok: true }, () => {
      type("Revised note with more text");
      pick("A");
    });
    expect(note().value).toBe("Revised note with more text");
    expect(shownGrade()).toBe("A");
    // The opened values still move to the saved read, so the next save posts both as changes.
    expect(hidden("openedGrade")).toBe("S");
    expect(hidden("openedNote")).toBe("Revised note");
  });

  it("a save another hand cut off moves nothing when that hand comes back", () => {
    draw(opened);
    type("Draft");
    submit();
    draw(opened, { sending: "save-evaluation" });
    draw(opened, { sending: "star" });
    draw(
      { grade: "S", note: "Another person's note", updatedAt: at },
      { sending: null, answer: { ok: true } },
    );
    expectNothingMoved("Draft");
  });

  it("a submit that never went in flight moves nothing on a later reread", () => {
    draw(opened);
    type("Draft");
    submit();
    draw(
      { grade: "S", note: "Another person's note", updatedAt: at },
      { sending: null, answer: { ok: true } },
    );
    expectNothingMoved("Draft");
  });

  it("a save that comes back without a new read keeps what the person saved on screen", () => {
    draw(opened);
    type("Revised note");
    pick("A");
    submit();
    draw(opened, { sending: "save-evaluation" });
    draw(opened, { sending: null, answer: { ok: true } });
    expect(shownGrade()).toBe("A");
    expect(note().value).toBe("Revised note");
    expect(hidden("openedGrade")).toBe("B");
    expect(hidden("openedNote")).toBe("Initial note");
  });

  it("a save pressed again while in flight still shows the saved evaluation when it lands", () => {
    draw(opened);
    type("Revised note");
    submit();
    draw(opened, { sending: "save-evaluation" });
    submit();
    draw(opened, { sending: "save-evaluation" });
    draw(
      { grade: "S", note: "Revised note", updatedAt: at },
      { sending: null, answer: { ok: true } },
    );
    expect(shownGrade()).toBe("S");
    expect(hidden("openedGrade")).toBe("S");
    expect(hidden("openedNote")).toBe("Revised note");
  });

  it("a save sent after another reread, coming back without a new read, keeps the person's edit", () => {
    const reread: CandidateEvaluation = {
      grade: "S",
      note: "Another person's note",
      updatedAt: at,
    };
    draw(opened);
    draw(reread);
    type("Revised note");
    submit();
    draw(reread, { sending: "save-evaluation" });
    draw(reread, { sending: null, answer: { ok: true } });
    expectNothingMoved("Revised note");
  });

  it("the reread leg that names no verb is still this form's save", () => {
    draw(opened);
    type("Revised note");
    submit();
    draw(opened, { sending: "save-evaluation" });
    draw(opened, { sending: "" });
    draw(
      { grade: "S", note: "Revised note", updatedAt: at },
      { sending: null, answer: { ok: true } },
    );
    expect(shownGrade()).toBe("S");
    expect(hidden("openedGrade")).toBe("S");
  });

  it("an earlier save's fields are not replayed by a later hand", () => {
    draw(opened);
    type("Revised note");
    saveLands({ grade: "B", note: "Revised note", updatedAt: at }, { ok: true });
    // The person goes back to the text the save posted; another hand then rereads the room.
    type("Revised note");
    draw({ grade: "B", note: "Revised note", updatedAt: at }, { sending: "save-evaluation" });
    draw(
      { grade: "S", note: "Another person's note", updatedAt: at },
      { sending: null, answer: { ok: true } },
    );
    expect(shownGrade()).toBe("B");
    expect(note().value).toBe("Revised note");
    expect(hidden("openedGrade")).toBe("B");
    expect(hidden("openedNote")).toBe("Revised note");
  });

  it("opts out of the browser's form restoration, which would put old picks beside a new read's opened values", () => {
    draw(opened);
    expect(container.querySelector("form")?.getAttribute("autocomplete")).toBe("off");
  });

  it("a refused save moves nothing", () => {
    draw(opened);
    type("Overlong note");
    saveLands({ grade: "S", note: "Another person's note", updatedAt: at }, { error: "refused" });
    expectNothingMoved("Overlong note");
  });

  it("preserves an untouched empty rating for both new and previously unrated candidates", () => {
    draw(null);
    expect(shownGrade()).toBeNull();
    submit();
    draw(null, { sending: "save-evaluation" });
    draw({ grade: null, note: "", updatedAt: at }, { sending: null, answer: { ok: true } });
    expect(shownGrade()).toBeNull();

    type("Note only");
    submit();
    draw(null, { sending: "save-evaluation" });
    draw(
      { grade: null, note: "Note only", updatedAt: at },
      { sending: null, answer: { ok: true } },
    );
    expect(shownGrade()).toBeNull();
    expect(hidden("openedGrade")).toBe("");
    expect(hidden("openedNote")).toBe("Note only");
  });
});
