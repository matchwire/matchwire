import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Switch } from "./switch";

/** §8 Switch: role="switch", state on aria-checked + thumb position, tokens only, reduced motion. */
describe("Switch", () => {
  it("renders role=switch with aria-checked and the wire track when on", () => {
    const markup = renderToStaticMarkup(<Switch checked aria-label="Use rule" />);
    expect(markup).toContain('role="switch"');
    expect(markup).toContain('aria-checked="true"');
    expect(markup).toContain("bg-wire-solid");
    expect(markup).toContain("ml-auto");
    expect(markup).toContain('type="button"');
  });

  it("shows the off state as ink-tint with the thumb at rest — never color alone", () => {
    const markup = renderToStaticMarkup(<Switch checked={false} aria-label="Use rule" />);
    expect(markup).toContain('aria-checked="false"');
    expect(markup).toContain("bg-ink-tint");
    expect(markup).toContain("mr-auto");
  });

  it("keeps the §12 focus ring and the motion-reduce escape on the track", () => {
    const markup = renderToStaticMarkup(<Switch checked aria-label="Use rule" />);
    expect(markup).toContain("focus-visible:outline-wire");
    expect(markup).toContain("motion-reduce:transition-none");
  });

  it("disables natively and dims", () => {
    const markup = renderToStaticMarkup(<Switch checked disabled aria-label="Use rule" />);
    expect(markup).toContain("disabled");
    expect(markup).toContain("disabled:opacity-50");
  });
});

const WRAPPED = /^<label([^>]*)><button([^>]*)><span[^>]*><\/span><\/button><\/label>$/;

describe("Switch target label (D-064)", () => {
  it("wraps the button in an empty coarse-hit-target label with matching for and keeps the h-5 w-9 track unexpanded", () => {
    const markup = renderToStaticMarkup(<Switch checked aria-label="Use rule" />);
    const wrapped = markup.match(WRAPPED);
    expect(wrapped).not.toBeNull();
    const labelAttrs = wrapped?.[1] ?? "";
    const buttonAttrs = wrapped?.[2] ?? "";
    expect(labelAttrs).toMatch(/class="[^"]*\bcoarse-hit-target\b[^"]*"/);
    expect(labelAttrs).not.toContain("data-testid");
    const htmlFor = labelAttrs.match(/\bfor="([^"]+)"/)?.[1];
    expect(htmlFor).toBeTruthy();
    expect(buttonAttrs).toContain(`id="${htmlFor}"`);
    expect(buttonAttrs).toContain('role="switch"');
    expect(buttonAttrs).toContain('aria-label="Use rule"');
    expect(buttonAttrs).toMatch(/class="[^"]*\bh-5\b[^"]*\bw-9\b[^"]*"/);
    expect(buttonAttrs).not.toContain("coarse-hit-target");
    // One switch, one label, nothing between them.
    expect(markup.match(/role="switch"/g)).toHaveLength(1);
    expect(markup.match(/<label/g)).toHaveLength(1);
  });

  it("uses the supplied id for both for and id or generates one", () => {
    const given = renderToStaticMarkup(<Switch checked id="switch-given" aria-label="x" />);
    expect(given).toContain('for="switch-given"');
    expect(given).toContain('id="switch-given"');
    const generated = renderToStaticMarkup(<Switch checked aria-label="x" />);
    const htmlFor = generated.match(/\bfor="([^"]+)"/)?.[1];
    expect(htmlFor).toBeTruthy();
    expect(htmlFor).not.toBe("switch-given");
    expect(generated).toContain(`id="${htmlFor}"`);
  });

  it("keeps data-testid on the button and derives <testid>-target for the label", () => {
    const markup = renderToStaticMarkup(<Switch checked aria-label="x" data-testid="x" />);
    const wrapped = markup.match(WRAPPED);
    expect(wrapped).not.toBeNull();
    expect(wrapped?.[1]).toContain('data-testid="x-target"');
    expect(wrapped?.[2]).toContain('data-testid="x"');
    expect(markup.match(/data-testid="x"/g)).toHaveLength(1);
  });

  it("applies className to the button only", () => {
    const markup = renderToStaticMarkup(<Switch checked aria-label="x" className="ml-2" />);
    const wrapped = markup.match(WRAPPED);
    expect(wrapped).not.toBeNull();
    expect(wrapped?.[1]).not.toContain("ml-2");
    expect(wrapped?.[2]).toMatch(/class="[^"]*\bml-2\b[^"]*"/);
  });
});

describe("Switch as a named form field", () => {
  const field = (checked: boolean) =>
    renderToStaticMarkup(
      <Switch
        name="contactUse"
        checked={checked}
        onCheckedChange={() => {}}
        aria-label="Use as a contact too"
        data-testid="x"
      />,
    );

  it("renders a named checked checkbox with role=switch and styles the track and thumb from its state", () => {
    const on = field(true);
    const input = on.match(/<input[^>]*>/)?.[0] ?? "";
    expect(input).toContain('type="checkbox"');
    expect(input).toContain('role="switch"');
    expect(input).toContain('name="contactUse"');
    expect(input).toContain('checked=""');
    expect(input).toContain('aria-label="Use as a contact too"');
    expect(input).toContain('data-testid="x"');
    expect(input).not.toContain("aria-checked");
    expect(on).not.toContain("<button");
    // The label is still the wordless finger target around it (D-064).
    expect(on).toMatch(/^<label[^>]*data-testid="x-target"/);
    const htmlFor = on.match(/\bfor="([^"]+)"/)?.[1];
    expect(input).toContain(`id="${htmlFor}"`);
    // The track's look comes from the checkbox, not from the drawn prop.
    for (const part of ["peer-checked:bg-wire-solid", "peer-checked:justify-end", "bg-ink-tint"]) {
      expect(on).toContain(part);
    }
    for (const part of [
      "peer-focus-visible:ring-2",
      "peer-focus-visible:outline-wire",
      "peer-disabled:opacity-50",
    ]) {
      expect(on).toContain(part);
    }
    expect(on).toContain("motion-reduce:transition-none");
    expect(on).toContain("h-5 w-9");
    expect(field(false).match(/<input[^>]*>/)?.[0]).not.toContain("checked");
  });

  it("renders a button with aria-checked and no checkbox without name", () => {
    const markup = renderToStaticMarkup(<Switch checked aria-label="x" data-testid="x" />);
    expect(markup).toMatch(WRAPPED);
    expect(markup).not.toContain("<input");
    expect(markup).not.toContain("name=");
  });
});
