import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Checkbox, Radio, RadioGroup } from "./checkbox";
import { renderJa } from "./i18n.test-helper";

/** Native toggles, wire accent（§5）, children as the label. */
describe("Checkbox", () => {
  it("wraps the input in a label with children as the visible text", () => {
    const markup = renderToStaticMarkup(
      <Checkbox name="agree" className="input-only" labelClassName="label-only">
        Agree
      </Checkbox>,
    );
    const label = markup.match(/<label[^>]*>/)?.[0];
    const input = markup.match(/<input[^>]*>/)?.[0];
    expect(label).toContain("label-only");
    expect(label).toContain("coarse-hit-target");
    expect(input).not.toContain("coarse-hit-target");
    expect(label).not.toContain("input-only");
    expect(input).toContain('type="checkbox"');
    expect(input).toContain("accent-wire-solid");
    expect(input).toContain("input-only");
    expect(input).not.toContain("label-only");
    expect(markup).toContain("Agree");
  });

  it("wraps a bare input (caller brings aria-label) in a wordless coarse-target label that derives -target from the testid (D-207)", () => {
    const markup = renderToStaticMarkup(
      <Checkbox
        aria-label="Select"
        className="mt-1 input-only"
        labelClassName="label-only"
        data-testid="row-select"
      />,
    );
    const label = markup.match(/<label[^>]*>/)?.[0] as string;
    const input = markup.match(/<input[^>]*>/)?.[0] as string;
    expect(label).toContain("coarse-hit-target");
    expect(label).toContain("items-start");
    expect(label).toContain('data-testid="row-select-target"');
    expect(label).not.toContain("label-only");
    expect(input).toContain('type="checkbox"');
    expect(input).toContain('aria-label="Select"');
    expect(input).toContain('data-testid="row-select"');
    expect(input).toContain("mt-1");
    expect(input).toContain("input-only");
    expect(input).not.toContain("coarse-hit-target");
    // No text node: the label is a box, never a second name for the control.
    expect(markup).toBe(`${label}${input}</label>`);
    expect(markup).not.toContain("labelClassName");
  });

  it("a bare input without a testid gets a label without one", () => {
    const markup = renderToStaticMarkup(<Checkbox aria-label="Select" />);
    expect(markup.match(/<label[^>]*>/)?.[0]).not.toContain("data-testid");
    expect(markup).not.toContain('data-testid="');
  });
});

describe("Radio / RadioGroup", () => {
  it("groups radios under a fieldset legend", () => {
    const markup = renderJa(
      <RadioGroup label="Visibility">
        <Radio name="scope" value="a" defaultChecked>
          Everyone
        </Radio>
        <Radio name="scope" value="b">
          Internal only
        </Radio>
      </RadioGroup>,
    );
    expect(markup).toContain("<fieldset");
    expect(markup).toContain("<legend");
    expect(markup.match(/<label[^>]*class="[^"]*coarse-hit-target/g)).toHaveLength(2);
    expect(markup).toContain("Visibility");
    expect(markup).toContain('type="radio"');
    expect(markup).toContain("accent-wire-solid");
    expect(markup).toContain("Everyone");
    expect(markup).toContain("Internal only");
    expect(markup).not.toContain("aria-describedby");
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain("必須");
  });

  it("AC4: marks the overall legend required and describes the fieldset with the alert without aria-invalid (D-215)", () => {
    const markup = renderJa(
      <RadioGroup
        label="Overall"
        required
        error="Select an overall rating."
        errorTestId="grade-error"
      >
        <Radio name="grade" value="a">
          A
        </Radio>
      </RadioGroup>,
    );
    const legend = markup.slice(markup.indexOf("<legend"), markup.indexOf("</legend>"));
    expect(legend).toMatch(/>Overall <span[^>]*>必須<\/span>/);
    expect(markup.split(">必須</span>").length - 1).toBe(1);
    const errorBox = markup.match(/<span id="([^"]+)" role="alert"[^>]*>/);
    expect(errorBox).not.toBeNull();
    expect(errorBox?.[0]).toContain('data-testid="grade-error"');
    expect(errorBox?.[0]).toContain("text-error-text");
    const fieldset = markup.match(/<fieldset[^>]*>/)?.[0];
    expect(fieldset).toContain(`aria-describedby="${errorBox?.[1]}"`);
    expect(markup).not.toContain("aria-invalid");
    expect(markup).not.toContain("aria-required");
    expect(markup).toContain("Select an overall rating.");
  });

  it("hint and error both reach the fieldset, hint first", () => {
    const markup = renderJa(
      <RadioGroup label="Overall" hint="Choose one" error="Please choose.">
        <Radio name="grade" value="a">
          A
        </Radio>
      </RadioGroup>,
    );
    const describedBy = markup.match(/<fieldset[^>]*aria-describedby="([^"]+)"/)?.[1] ?? "";
    const [hintId, errorId] = describedBy.split(" ");
    expect(hintId).toMatch(/-hint$/);
    expect(errorId).toMatch(/-error$/);
    expect(markup).toContain(`<span id="${hintId}"`);
    expect(markup).toContain(`<span id="${errorId}" role="alert"`);
  });
});
