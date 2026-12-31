import type { CandidateEvaluation } from "@matchwire/schema";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  changedEvaluationFields,
  EvaluationPanelFields,
  parseEvaluationForm,
} from "./evaluation-panel";

/**
 * The candidate room's quick evaluation fields: one four-value grade radio and
 * one 300-character comment, beside the hidden values the form opened with. Legacy pending,
 * sticky-tag, and memo controls must stay absent. Labels match the design mock.
 */

function render(node: ReactNode): string {
  const Stub = createRoutesStub([{ path: "/candidates/x", Component: () => <>{node}</> }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/candidates/x"]} />
    </I18nextProvider>,
  );
}

const evaluation: CandidateEvaluation = {
  grade: "S",
  note: "Schedule the first interview soon",
  updatedAt: "2026-07-16T00:00:00.000Z",
};

describe("EvaluationPanelFields", () => {
  const markup = render(<EvaluationPanelFields evaluation={evaluation} />);
  const empty = render(<EvaluationPanelFields evaluation={null} />);

  it("renders four labeled grade choices: S, A, B and none", () => {
    for (const testid of [
      "evaluation-grade-s",
      "evaluation-grade-a",
      "evaluation-grade-b",
      "evaluation-grade-none",
    ]) {
      expect(markup).toContain(`data-testid="${testid}"`);
    }
    expect(markup).toContain("S（ぜひ会いたい）");
    expect(markup).toContain("A（会いたい）");
    expect(markup).toContain("B（条件次第）");
    expect(markup).toContain("なし");
    // Preselect the current grade. An unevaluated candidate selects NOTHING
    // (D-221): None is a saved value, never a default.
    expect(markup).toMatch(/data-testid="evaluation-grade-s"[^>]*checked=""/);
    expect(empty).not.toMatch(/data-testid="evaluation-grade-none"[^>]*checked=""/);
    expect(empty).not.toContain('checked=""');
    // A SAVED None (grade null) is checked — the saved value, as the evaluation page shows it.
    const savedNone = render(
      <EvaluationPanelFields
        evaluation={{ grade: null, note: "", updatedAt: evaluation.updatedAt }}
      />,
    );
    expect(savedNone).toMatch(/data-testid="evaluation-grade-none"[^>]*checked=""/);
  });

  it("renders one short comment textarea with a 300-character limit and helper text", () => {
    expect(markup).toContain('data-testid="evaluation-note"');
    expect(markup).toMatch(/<textarea[^>]*maxLength="300"/);
    expect(markup).toContain("ひとことコメント");
    expect(markup).toContain("依頼した人が判定の理由を読みます。");
    expect(markup).toContain("Schedule the first interview soon");
  });

  it("renders exactly one textarea — the comment; no second memo field", () => {
    expect(markup.match(/<textarea/g)).toHaveLength(1);
  });

  it("stores the opening grade and comment in hidden fields, defaulting to none and empty for new evaluations", () => {
    expect(markup).toContain('<input type="hidden" name="openedGrade" value="S"/>');
    expect(markup).toContain(
      '<input type="hidden" name="openedNote" value="Schedule the first interview soon"/>',
    );
    expect(empty).toContain('<input type="hidden" name="openedGrade" value=""/>');
    expect(empty).toContain('<input type="hidden" name="openedNote" value=""/>');
    const savedNone = render(
      <EvaluationPanelFields
        evaluation={{ grade: null, note: "Two lines\nof notes", updatedAt: evaluation.updatedAt }}
      />,
    );
    expect(savedNone).toContain('<input type="hidden" name="openedGrade" value=""/>');
    expect(savedNone).toMatch(
      /<input type="hidden" name="openedNote" value="Two lines(\n|&#x0?[aA];|&#10;)of notes"\/>/,
    );
  });
});

describe("parseEvaluationForm", () => {
  function formOf(entries: Record<string, string>): FormData {
    const form = new FormData();
    for (const [key, value] of Object.entries(entries)) form.set(key, value);
    return form;
  }

  it("parses each grade and the cleared state", () => {
    expect(parseEvaluationForm(formOf({ grade: "S", note: "x" }))).toEqual({
      grade: "S",
      note: "x",
    });
    expect(parseEvaluationForm(formOf({ grade: "A", note: "" }))).toEqual({
      grade: "A",
      note: "",
    });
    expect(parseEvaluationForm(formOf({ grade: "B", note: "y" }))).toEqual({
      grade: "B",
      note: "y",
    });
    expect(parseEvaluationForm(formOf({ grade: "", note: "" }))).toEqual({
      grade: null,
      note: "",
    });
  });

  it("returns null on a malformed grade (C stays unrepresentable)", () => {
    expect(parseEvaluationForm(formOf({ grade: "C", note: "" }))).toBeNull();
  });

  it("saves an unselected grade as null without treating the POST as malformed (D-221)", () => {
    expect(parseEvaluationForm(formOf({ note: "" }))).toEqual({ grade: null, note: "" });
    expect(parseEvaluationForm(formOf({ note: "Quick note" }))).toEqual({
      grade: null,
      note: "Quick note",
    });
  });
});

describe("changedEvaluationFields", () => {
  function changed(entries: Record<string, string>) {
    const form = new FormData();
    for (const [key, value] of Object.entries(entries)) form.set(key, value);
    const parsed = parseEvaluationForm(form);
    if (parsed === null) throw new Error("malformed grade");
    return changedEvaluationFields(form, parsed);
  }

  it("leaves out a field equal to its opened value, and keeps the one that differs", () => {
    expect(changed({ grade: "B", note: "New", openedGrade: "B", openedNote: "Old" })).toEqual({
      note: "New",
    });
    expect(changed({ grade: "S", note: "Old", openedGrade: "B", openedNote: "Old" })).toEqual({
      grade: "S",
    });
    expect(changed({ grade: "S", note: "New", openedGrade: "B", openedNote: "Old" })).toEqual({
      grade: "S",
      note: "New",
    });
    expect(changed({ grade: "B", note: "Old", openedGrade: "B", openedNote: "Old" })).toEqual({});
  });

  it("treats unselected and none as equivalent for new evaluations and detects clearing a prior grade", () => {
    expect(changed({ note: "", openedGrade: "", openedNote: "" })).toEqual({});
    expect(changed({ grade: "", note: "", openedGrade: "", openedNote: "" })).toEqual({});
    expect(changed({ grade: "", note: "Old", openedGrade: "A", openedNote: "Old" })).toEqual({
      grade: null,
    });
    expect(changed({ grade: "A", note: "", openedGrade: "A", openedNote: "Old" })).toEqual({
      note: "",
    });
  });

  it("takes a field posted without its opened value as changed", () => {
    expect(changed({ grade: "B", note: "Old" })).toEqual({ grade: "B", note: "Old" });
    expect(changed({ grade: "B", note: "Old", openedNote: "Old" })).toEqual({ grade: "B" });
    expect(changed({ grade: "B", note: "Old", openedGrade: "B" })).toEqual({ note: "Old" });
  });

  it("reads CRLF, CR and LF line breaks as the same comment, and passes a changed comment as posted", () => {
    expect(
      changed({ grade: "B", note: "One\r\nTwo", openedGrade: "B", openedNote: "One\nTwo" }),
    ).toEqual({});
    expect(
      changed({ grade: "B", note: "One\nTwo", openedGrade: "B", openedNote: "One\r\nTwo" }),
    ).toEqual({});
    expect(
      changed({ grade: "B", note: "One\rTwo", openedGrade: "B", openedNote: "One\nTwo" }),
    ).toEqual({});
    expect(
      changed({ grade: "B", note: "One\r\nThree", openedGrade: "B", openedNote: "One\nTwo" }),
    ).toEqual({ note: "One\r\nThree" });
  });

  it("returns null on an opened grade outside the vocabulary or an opened value that is not text", () => {
    expect(changed({ grade: "B", note: "", openedGrade: "C", openedNote: "" })).toBeNull();
    const form = new FormData();
    form.set("grade", "B");
    form.set("note", "");
    form.set("openedNote", new Blob(["x"]));
    expect(changedEvaluationFields(form, { grade: "B", note: "" })).toBeNull();
    const gradeFile = new FormData();
    gradeFile.set("openedGrade", new Blob(["S"]));
    expect(changedEvaluationFields(gradeFile, { grade: "B", note: "" })).toBeNull();
  });
});
