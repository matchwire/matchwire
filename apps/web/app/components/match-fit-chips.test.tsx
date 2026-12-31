import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { MatchFitChips } from "./match-fit-chips";

/**
 * The axis name sits a shade lighter than the verdict word on every chip
 * (D-087). On the “Fits” chip the success tint lifts the ground, and `fg-faint`
 * there falls under 4.5:1 in both themes (design README §4, D-200), so that one
 * chip's axis name is `fg-muted` while the outline chips keep `fg-faint` on
 * their transparent ground.
 */

const render = () =>
  renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <MatchFitChips
        fit={{ salary: "fit", workstyle: "near", occupation: "out", location: "none" }}
        testId="card"
      />
    </I18nextProvider>,
  );

/** One axis's chip: its opening tag, the axis-name span and the verdict word. */
function chipOf(markup: string, axis: string): string {
  return (
    new RegExp(`<span[^>]*data-testid="card-fit-${axis}"[^>]*>.*?</span>[^<]*</span>`).exec(
      markup,
    )?.[0] ?? ""
  );
}

describe("MatchFitChips axis-name tone", () => {
  it("uses fg-muted without fg-faint for matching axes on the success tint", () => {
    const chip = chipOf(render(), "salary");
    expect(chip).toContain("bg-success-tint");
    expect(chip).toMatch(/<span class="text-fg-muted">年収<\/span>/);
    expect(chip).not.toContain("text-fg-faint");
  });

  it("keeps fg-faint on transparent outlined chips for close and out-of-range axes", () => {
    const markup = render();
    expect(chipOf(markup, "workstyle")).toMatch(/<span class="text-fg-faint">働き方・出社<\/span>/);
    expect(chipOf(markup, "occupation")).toMatch(/<span class="text-fg-faint">職種<\/span>/);
    expect(chipOf(markup, "workstyle")).not.toContain("bg-success-tint");
  });

  it("omits chips for missing axes", () => {
    expect(render()).not.toContain('data-testid="card-fit-location"');
  });
});
