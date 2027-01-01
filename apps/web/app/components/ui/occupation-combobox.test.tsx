import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { classesByTestId } from "../../testing/tag-classes";
import { OccupationCombobox, type OccupationSelection } from "./occupation-combobox";

/**
 * Static SSR covers combobox/listbox roles, unrestricted empty-state copy, and
 * the one chip kind a selection renders as. Styleguide E2E tests cover
 * debounced fetch, option selection, and chip removal.
 */

const SRE: OccupationSelection = {
  id: "00000000-0000-4000-8000-00000000a001",
  name: "Site Reliability Engineer",
};
const SE: OccupationSelection = {
  id: "00000000-0000-4000-8000-00000000a002",
  name: "Software Engineer",
};

/** A title-derived suggestion is the same `{ id, name }` reference a pick makes. */
const SRE_HIT: OccupationSelection = SRE;
const SE_HIT: OccupationSelection = SE;

function render(
  value: OccupationSelection[],
  maxSelected?: number,
  ceilingNote?: string,
  suggestions?: {
    suggestions?: readonly OccupationSelection[];
    suggestionsLabel?: string;
  },
): string {
  // useFetcher needs a data router — stub one route around the component.
  const Stub = createRoutesStub([
    {
      path: "/styleguide",
      Component: () => (
        <OccupationCombobox
          value={value}
          onChange={() => undefined}
          maxSelected={maxSelected}
          ceilingNote={ceilingNote}
          suggestions={suggestions?.suggestions}
          suggestionsLabel={suggestions?.suggestionsLabel}
          data-testid="occ"
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/styleguide"]} />
    </I18nextProvider>,
  );
}

function expectNoLimitCopy(markup: string) {
  expect(markup).not.toContain("20");
  expect(markup).not.toContain("上限");
  expect(markup).not.toContain("最大");
}

describe("OccupationCombobox static render", () => {
  it("renders the combobox input with the mock's catalog copy; listbox stays closed", () => {
    const markup = render([]);
    expect(markup).toContain('role="combobox"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain("職種名で検索(例: SRE、経理、デザイナー)");
    expect(markup).toContain("希望職種を検索");
    expect(markup).not.toContain('role="listbox"');
  });

  it("shows unrestricted occupations in the chip area for empty values", () => {
    const markup = render([]);
    expect(markup).toContain("職種を限定しない");
  });

  it("the input's wrapper carries the chips-to-input gap itself: `mt-1.5 max-w-md`, the skills picker's spelling (search-skills-picker.tsx)", () => {
    expect(render([])).toContain('class="relative mt-1.5 max-w-md"');
    expect(render([SRE])).toContain('class="relative mt-1.5 max-w-md"');
  });

  it("every selection is one tier1 chip with its name and a remove control — no quiet chip", () => {
    const markup = render([SRE, SE]);
    expect(markup).toContain(">Site Reliability Engineer<");
    expect(markup).toContain(">Software Engineer<");
    // The tier1 wire tint, once per chip; the quiet skin is not a chip kind here.
    expect(markup.match(/bg-wire-tint/g)).toHaveLength(2);
    expect(markup).toContain('aria-label="Site Reliability Engineerを外す"');
    expect(markup).toContain('aria-label="Software Engineerを外す"');
    // The shared “× Remove” button provides the larger touch target.
    expect(
      markup.match(
        /<button type="button" class="coarse-hit-target inline-flex h-4 [^"]*" aria-label="[^"]+を外す"><svg[^>]*>.*?<\/svg>外す<\/button>/g,
      ),
    ).toHaveLength(2);
    expect(markup).not.toMatch(/>×<\/button>/);
    expect(markup).not.toContain("職種を限定しない");
  });

  it("waits for hydration at and below the ceiling without adding limit copy", () => {
    const markup = render([SRE, SE], 2);
    expect(markup).toContain('disabled=""');
    expect(markup).not.toContain("上限");
    expect(markup).not.toContain("最大");
    expect(markup).not.toContain('data-testid="occ-ceiling-note"');
    const below = render([SRE], 2);
    expect(below).toContain('disabled=""');
  });

  it("disables at the ceiling and connects the opt-in note with aria-describedby", () => {
    const note = "Remove an occupation to add another.";
    const markup = render([SRE, SE], 2, note);
    expect(markup).toContain('disabled=""');
    expect(markup).toContain('data-testid="occ-ceiling-note"');
    expect(markup).toContain(note);
    expect(markup).toContain("aria-describedby");
    // Explain the reason without advertising a numeric maximum or "limit".
    expectNoLimitCopy(markup);
  });

  // Goes with the decision it holds, in the pull request that supersedes D-142.
  it("below the ceiling the field says nothing beyond its chips: no note, in any wording (D-142)", () => {
    const textOf = (markup: string) => markup.replace(/<[^>]*>/g, "");
    const retired = "the note under the occupation field is retired (D-142)";
    expect(textOf(render([])), retired).toBe("職種を限定しない");
    expect(textOf(render([SRE], 2, "No more entries.")), retired).toBe(
      "Site Reliability Engineer外す",
    );
  });

  it("waits for hydration without showing a note below the ceiling", () => {
    const markup = render([SRE], 2, "No more entries.");
    expect(markup).not.toContain('data-testid="occ-ceiling-note"');
    expect(markup).not.toContain("aria-describedby");
    expect(markup).toContain('disabled=""');
  });
});

describe("OccupationCombobox suggestions row", () => {
  const LABEL = "Suggestions from title";

  it("no prop / empty / every candidate already selected / at the cap → the row is not in the DOM", () => {
    expect(render([])).not.toContain('data-testid="occ-suggestions"');
    expect(
      render([], undefined, undefined, { suggestions: [], suggestionsLabel: LABEL }),
    ).not.toContain('data-testid="occ-suggestions"');
    expect(
      render([SRE], undefined, undefined, { suggestions: [SRE_HIT], suggestionsLabel: LABEL }),
    ).not.toContain('data-testid="occ-suggestions"');
    const atCap = render([SRE, SE], 2, undefined, {
      suggestions: [SE_HIT],
      suggestionsLabel: LABEL,
    });
    expect(atCap).not.toContain('data-testid="occ-suggestions"');
    expect(atCap).not.toContain(LABEL);
  });

  it("candidates → the heading line and one “＋ {name}” button each; no sub-line under any of them", () => {
    const markup = render([], undefined, undefined, {
      suggestions: [SRE_HIT, SE_HIT],
      suggestionsLabel: LABEL,
    });
    expect(markup).toContain('data-testid="occ-suggestions"');
    expect(markup).toContain(LABEL);
    expect(markup).toContain('data-testid="occ-suggestion-0"');
    expect(markup).toContain('data-testid="occ-suggestion-1"');
    expect(markup).toContain('aria-label="Site Reliability Engineerを追加"');
    expect(markup).toContain('aria-label="Software Engineerを追加"');
    expect(markup.match(/<button type="button" aria-label="[^"]+を追加"/g)).toHaveLength(2);
    // Quiet skin, no amber, no fill: a suggestion is input help, not a decision.
    expect(markup).toContain("border-border-soft");
    // The pill itself is the 44×44 seat on a coarse pointer, still a pill (D-278).
    for (const testId of ["occ-suggestion-0", "occ-suggestion-1"]) {
      expect(classesByTestId(markup, testId), testId).toEqual(
        expect.arrayContaining(["coarse-hit-target", "rounded-full", "border-border-soft"]),
      );
    }
    expect(markup).not.toContain("bg-wire-tint text-wire-text");
    // A suggestion shows only “＋ {name}” on its button,
    // so no sub-line of any wording can ride along.
    expect(markup).toContain(
      '>＋</span><span class="truncate">Site Reliability Engineer</span></button>',
    );
    expect(markup).toContain('>＋</span><span class="truncate">Software Engineer</span></button>');
    expect(markup).not.toContain("でヒット");
  });

  it("an already-selected number drops out of the row while the rest stays", () => {
    const markup = render([SRE], undefined, undefined, {
      suggestions: [SRE_HIT, SE_HIT],
      suggestionsLabel: LABEL,
    });
    expect(markup).toContain('data-testid="occ-suggestions"');
    expect(markup).not.toContain('aria-label="Site Reliability Engineerを追加"');
    expect(markup).toContain('data-testid="occ-suggestion-0"');
    expect(markup).not.toContain('data-testid="occ-suggestion-1"');
    expect(markup).toContain('aria-label="Software Engineerを追加"');
  });
});
