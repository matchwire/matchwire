import { describe, expect, it } from "vitest";
import { renderJa } from "./i18n.test-helper";
import { MaskedField } from "./masked-field";

/**
 * MaskedField structurally pairs a kind-specific placeholder with a reason.
 * `reason` is required and both spans always render, so a bare masked value
 * cannot be produced.
 */
describe("MaskedField", () => {
  it("shows the anonymous candidate label and reason for kind=name", () => {
    const markup = renderJa(
      <MaskedField
        kind="name"
        reason="Name and current employer remain private until you accept contact."
      />,
    );
    expect(markup).toContain("匿名の候補者");
    expect(markup).toContain("until you accept contact.");
  });

  it("shows the private value label and reason for kind=value", () => {
    const markup = renderJa(
      <MaskedField kind="value" reason="The candidate has chosen to hide their current salary." />,
    );
    expect(markup).toContain("非公開");
    expect(markup).toContain("The candidate has chosen to hide their current salary.");
  });

  it("never renders a bare *** placeholder", () => {
    const markup = renderJa(<MaskedField kind="value" reason="Private." />);
    expect(markup).not.toContain("***");
  });
});
