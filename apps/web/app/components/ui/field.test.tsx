import { describe, expect, it } from "vitest";
import { Field } from "./field";
import { renderJa } from "./i18n.test-helper";
import { Input, Textarea } from "./input";
import { Select } from "./select";

/** §2 form shape（label above）+ §7 inline error in one place, wired to the control (D-215). */
describe("Field", () => {
  const openTag = (markup: string, tag: string): string =>
    markup.match(new RegExp(`<${tag}[^>]*>`))?.[0] ?? "";
  const attribute = (tag: string, name: string): string | undefined =>
    tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
  const labelBlock = (markup: string): string =>
    markup.slice(markup.indexOf("<label"), markup.indexOf("</label>"));

  it("renders label above the control inside one <label>", () => {
    const markup = renderJa(
      <Field label="Job title">
        <Input name="title" />
      </Field>,
    );
    expect(markup).toContain("<label");
    expect(markup).toContain("Job title");
    expect(markup.indexOf("Job title")).toBeLessThan(markup.indexOf("<input"));
  });

  it("AC2: includes the required marker once as a separate word in the job title label", () => {
    const markup = renderJa(
      <Field label="Job title" required>
        <Input />
      </Field>,
    );
    const label = labelBlock(markup);
    expect(label).toMatch(/Job title <span[^>]*>必須<\/span>/);
    expect(label).not.toContain("Job title<span");
    expect(markup.split(">必須</span>").length - 1).toBe(1);
    // A visible word, never an attribute: drafts still save half-finished.
    expect(markup).not.toContain("aria-required");
    expect(markup).not.toMatch(/<input[^>]*\srequired/);
  });

  it("AC1: the error box sits outside the <label> with role=alert and an id the control describes itself with", () => {
    const markup = renderJa(
      <Field label="Job title" error="Enter a value." errorTestId="posting-title-error">
        <Input name="title" />
      </Field>,
    );
    const errorBox = markup.match(/<span id="[^"]+" role="alert"[^>]*>/)?.[0] ?? "";
    expect(errorBox).not.toBe("");
    expect(markup.indexOf("</label>")).toBeLessThan(markup.indexOf(errorBox));
    expect(errorBox).toContain('data-testid="posting-title-error"');
    expect(errorBox).toContain("text-error-text");
    const errorId = attribute(errorBox, "id");
    const input = openTag(markup, "input");
    expect(attribute(input, "aria-describedby")).toBe(errorId);
    expect(attribute(input, "aria-invalid")).toBe("true");
    expect(input).toContain("border-error-text");
  });

  it("AC1: hint only → the hint's id alone, no aria-invalid; hint and error → both ids in order", () => {
    const hintOnly = renderJa(
      <Field label="Desired salary" hint="Enter in units of 10,000 yen">
        <Input />
      </Field>,
    );
    const hintId = attribute(
      hintOnly.match(/<span id="[^"]+" class="[^"]*text-fg-faint/)?.[0] ?? "",
      "id",
    );
    expect(hintId).toBeDefined();
    expect(attribute(openTag(hintOnly, "input"), "aria-describedby")).toBe(hintId);
    expect(hintOnly).not.toContain("aria-invalid");
    expect(hintOnly).not.toContain('role="alert"');

    const both = renderJa(
      <Field label="Desired salary" hint="Enter in units of 10,000 yen" error="Enter a number.">
        <Input />
      </Field>,
    );
    const describedBy = attribute(openTag(both, "input"), "aria-describedby") ?? "";
    const [first, second] = describedBy.split(" ");
    expect(first).toMatch(/-hint$/);
    expect(second).toMatch(/-error$/);
    expect(both).toContain(`<span id="${first}"`);
    expect(both).toContain(`<span id="${second}" role="alert"`);
    expect(both.indexOf("</label>")).toBeLessThan(both.indexOf(`<span id="${first}"`));
  });

  it("AC3: the caller's explicit invalid and aria-describedby win over the Field's wiring", () => {
    const markup = renderJa(
      <Field label="Job title" error="Enter a value.">
        <Input invalid={false} aria-describedby="elsewhere" />
      </Field>,
    );
    const input = openTag(markup, "input");
    expect(input).not.toContain("aria-invalid");
    expect(attribute(input, "aria-describedby")).toBe("elsewhere");
  });

  it("Textarea and Select inside a Field wear the same wiring", () => {
    const textarea = renderJa(
      <Field label="Note" error="Too long.">
        <Textarea />
      </Field>,
    );
    const textareaTag = openTag(textarea, "textarea");
    expect(attribute(textareaTag, "aria-describedby")).toMatch(/-error$/);
    expect(attribute(textareaTag, "aria-invalid")).toBe("true");
    const select = renderJa(
      <Field label="Employment type" hint="Choose one">
        <Select>
          <option value="">—</option>
        </Select>
      </Field>,
    );
    const selectTag = openTag(select, "select");
    expect(attribute(selectTag, "aria-describedby")).toMatch(/-hint$/);
    expect(selectTag).not.toContain("aria-invalid");
  });

  it("outside a Field the controls add nothing", () => {
    const markup = renderJa(<Input name="q" />);
    expect(markup).not.toContain("aria-describedby");
    expect(markup).not.toContain("aria-invalid");
  });

  it("renders hint (faint) and error (§4 error-text) below the control", () => {
    const markup = renderJa(
      <Field label="Desired salary" hint="Enter in units of 10,000 yen" error="Enter a number.">
        <Input />
      </Field>,
    );
    expect(markup).toContain("Enter in units of 10,000 yen");
    expect(markup).toContain("text-fg-faint");
    expect(markup).toContain("Enter a number.");
    expect(markup).toContain("text-error-text");
  });

  it("omits hint and error blocks when absent (a null error is absent too)", () => {
    const markup = renderJa(
      <Field label="Note" error={null}>
        <Input />
      </Field>,
    );
    expect(markup).not.toContain("text-sub text-error-text");
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain("必須");
  });
});
