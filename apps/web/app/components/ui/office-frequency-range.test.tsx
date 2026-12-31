import {
  type DesiredOfficeFrequency,
  FULL_OFFICE_FREQUENCY,
  OFFICE_FREQUENCY_LEVELS,
  type OfficeFrequencyLevel,
  officeFrequencyIndex,
} from "@matchwire/schema";
import fc from "fast-check";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import {
  OfficeFrequencyRange,
  officeFrequencyRangeLabel,
  toggleOfficeFrequencyStep,
} from "./office-frequency-range";

/**
 * SSR static render covers the office-frequency range and
 * posture): the 6-step toggle row's structure, catalog wiring, and mock
 * vocabulary. Interactive halves (endpoint clicks filling the middle,
 * collapse, the return to the whole scale) are asserted in e2e (ADR-0057);
 * the click semantics are the `toggleOfficeFrequencyStep` unit + property
 * tests below — every click goes through that pure function, so "a
 * non-contiguous selection cannot be built" and "a click never leaves the
 * scale unset" are proved here, without a browser.
 */

const level = (index: number): OfficeFrequencyLevel => {
  const found = OFFICE_FREQUENCY_LEVELS[index];
  if (found === undefined) throw new Error(`no level at index ${index}`);
  return found;
};

const range = (min: number, max: number): DesiredOfficeFrequency => ({
  min: level(min),
  max: level(max),
});

describe("toggleOfficeFrequencyStep (pure click semantics, the mock's four rules)", () => {
  it("unset (the posting editor's unstated axis) → the clicked single step", () => {
    expect(toggleOfficeFrequencyStep(undefined, "office_1_2_days")).toEqual(range(2, 2));
  });

  it("a click below the range extends it down, keeping max", () => {
    expect(toggleOfficeFrequencyStep(range(2, 3), "remote_only")).toEqual(range(0, 3));
  });

  it("a click above the range extends it up, keeping min", () => {
    expect(toggleOfficeFrequencyStep(range(2, 3), "office_daily")).toEqual(range(2, 5));
  });

  it("a click inside a multi-step range restarts at that single step (endpoints included)", () => {
    expect(toggleOfficeFrequencyStep(range(1, 4), "office_1_2_days")).toEqual(range(2, 2));
    expect(toggleOfficeFrequencyStep(range(1, 4), "office_monthly")).toEqual(range(1, 1));
    expect(toggleOfficeFrequencyStep(range(1, 4), "office_3_4_days")).toEqual(range(3, 3));
    // max endpoint of a multi-step range: collapse to it, never unset.
    expect(toggleOfficeFrequencyStep(range(1, 4), "office_daily_remote_ok")).toEqual(range(4, 4));
  });

  it("restores the full scale rather than unset on reselecting the sole active step", () => {
    expect(toggleOfficeFrequencyStep(range(4, 4), "office_daily_remote_ok")).toEqual(
      FULL_OFFICE_FREQUENCY,
    );
    expect(FULL_OFFICE_FREQUENCY).toEqual(range(0, 5));
  });

  it("any click sequence from a range yields a contiguous range with min <= max — never unset", () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat({ max: 5 }).map(level), { minLength: 1, maxLength: 30 }),
        (clicks) => {
          let value: DesiredOfficeFrequency = FULL_OFFICE_FREQUENCY;
          for (const clicked of clicks) {
            value = toggleOfficeFrequencyStep(value, clicked);
            expect(officeFrequencyIndex(value.min)).toBeLessThanOrEqual(
              officeFrequencyIndex(value.max),
            );
          }
        },
      ),
    );
  });
});

describe("officeFrequencyRangeLabel (shared display derivation)", () => {
  const t = jaTestInstance().t;

  it("shows no preference for unset values", () => {
    expect(officeFrequencyRangeLabel(t, undefined)).toBe("こだわらない");
  });

  it("a single step = its short label", () => {
    expect(officeFrequencyRangeLabel(t, range(0, 0))).toBe("出社なし");
    expect(officeFrequencyRangeLabel(t, range(4, 4))).toBe("在宅の余地が必要な毎日出社");
  });

  it("joins short endpoint labels using officeRangeLabel", () => {
    expect(officeFrequencyRangeLabel(t, range(1, 3))).toBe("月に数回〜週3〜4日");
    expect(officeFrequencyRangeLabel(t, range(0, 5))).toBe("出社なし〜毎日出社");
  });
});

function render(props: Partial<Parameters<typeof OfficeFrequencyRange>[0]> = {}): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <OfficeFrequencyRange value={props.value} onChange={() => {}} {...props} />
    </I18nextProvider>,
  );
}

function isBetweenEndpoints(index: number) {
  return index >= 1 && index <= 3;
}

describe("OfficeFrequencyRange (SSR static, ja catalog)", () => {
  it("renders the 6-step button row with the mock's full labels and aria-pressed", () => {
    const markup = render();
    expect(markup).toContain('aria-label="出社の頻度"');
    expect((markup.match(/aria-pressed="false"/g) ?? []).length).toBe(6);
    expect(markup).not.toContain('aria-pressed="true"');
    expect(markup).toContain(">出社なし(フルリモート)<");
    expect(markup).toContain(">出社は月に数回まで<");
    expect(markup).toContain(">出社は週1〜2日<");
    expect(markup).toContain(">出社は週3〜4日<");
    expect(markup).toContain(">毎日出社でかまわないが、家庭や体調などで在宅にできる環境は必要<");
    expect(markup).toContain(">毎日出社でかまわない<");
  });

  it("each of the six steps wears coarse-hit-target itself — the part, not the route, owns the 44", () => {
    const markup = render({ "data-testid": "ofr" });
    const steps = (markup.match(/<button[^>]*>/g) ?? []).filter((b) =>
      b.includes('data-testid="ofr-step-'),
    );
    expect(steps).toHaveLength(6);
    for (const step of steps) expect(step).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
  });

  it("presses all six steps and labels the range from fully remote to daily attendance without a reset control", () => {
    const markup = render({ value: FULL_OFFICE_FREQUENCY, "data-testid": "ofr" });
    expect((markup.match(/aria-pressed="true"/g) ?? []).length).toBe(6);
    expect(markup).toContain("受け入れる範囲:");
    expect(markup).toContain("出社なし〜毎日出社");
    // The six steps are the ONLY hands: no seventh button under any name returns anywhere.
    expect(markup.match(/<button/g)).toHaveLength(6);
  });

  it("presses all and only the steps inside the inclusive range", () => {
    const markup = render({ value: range(1, 3), "data-testid": "ofr" });
    for (const [index, entry] of OFFICE_FREQUENCY_LEVELS.entries()) {
      const pressed = isBetweenEndpoints(index) ? "true" : "false";
      expect(markup).toMatch(
        new RegExp(`aria-pressed="${pressed}"[^>]*data-testid="ofr-step-${entry}"`),
      );
    }
  });

  it("a set range shows the range label and no reset button", () => {
    const markup = render({ value: range(1, 3), "data-testid": "ofr" });
    expect(markup).toContain("月に数回〜週3〜4日");
    expect(markup.match(/<button/g)).toHaveLength(6);
  });
});
