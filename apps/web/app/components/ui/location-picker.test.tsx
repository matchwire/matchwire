import { COUNTRY_CODES } from "@matchwire/schema";
import fc from "fast-check";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { LocationPicker, withLocationPreference } from "./location-picker";

/**
 * Static SSR covers the two-stage picker and catalog wiring. E2E verification
 * covers select-to-chip, removal, and save round trips (ADR-0057). Pure
 * addition semantics are covered by the
 * `withLocationPreference` unit tests below.
 */

function render(props: Partial<Parameters<typeof LocationPicker>[0]> = {}): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <LocationPicker value={props.value ?? []} onChange={() => {}} {...props} />
    </I18nextProvider>,
  );
}

describe("LocationPicker country select", () => {
  it("renders the localized country selector with exactly the four markets", () => {
    const markup = render();
    expect(markup).toContain('aria-label="国を選ぶ"');
    expect(markup).toContain(">国を選ぶ…<");
    const optionCodes = [...markup.matchAll(/<option value="([A-Z]{2})"/g)].map((m) => m[1]);
    expect(optionCodes.length).toBe(COUNTRY_CODES.length);
    expect([...optionCodes].sort()).toEqual(["CN", "JP", "TW", "US"]);
    // The Japanese catalog intentionally shortens Intl's formal US name.
    expect(markup).toContain(">アメリカ<");
    expect(markup).not.toContain("アメリカ合衆国");
    expect(markup).toContain(">日本<");
    expect(markup).toContain(">中国<");
    expect(markup).toContain(">台湾<");
  });

  it("lists defaultCountry first without adding it to the value (16§5-4)", () => {
    const markup = render({ defaultCountry: "JP", "data-testid": "picker" });
    const first = markup.match(/<option value="([A-Z]{2})"/);
    expect(first?.[1]).toBe("JP");
    // The current country is a starting point, never an auto-added desire.
    expect(markup).not.toContain('data-testid="picker-chips"');
  });
});

describe("LocationPicker region slot", () => {
  it("a grouped country (JP) shows the region select with optgroups AND the add-whole button", () => {
    const markup = render({ initialCountry: "JP" });
    expect(markup).toContain('aria-label="日本の地域を選ぶ"');
    expect(markup).toContain(">地域を選ぶ…<");
    // The 7 traditional region optgroups, labelled from the locations catalog.
    expect(markup).toContain('<optgroup label="北海道・東北">');
    expect(markup).toContain('<optgroup label="関東">');
    expect(markup).toContain('<optgroup label="九州・沖縄">');
    expect(markup).toContain(">東京都<");
    expect(markup).toContain("日本（全体）を追加");
  });

  it("a flat-curated country (US) shows the region select without optgroups", () => {
    const markup = render({ initialCountry: "US" });
    expect(markup).toContain('aria-label="アメリカの地域を選ぶ"');
    expect(markup).not.toContain("<optgroup");
    expect(markup).toContain(">カリフォルニア州<");
    expect(markup).toContain(">コロンビア特別区<");
    expect(markup).toContain("アメリカ（全体）を追加");
  });

  it("every market country carries a region drill-down (CN and TW too)", () => {
    expect(render({ initialCountry: "CN" })).toContain(">北京市<");
    expect(render({ initialCountry: "TW" })).toContain(">台北市<");
  });

  it("an already-selected region stays listed but disabled", () => {
    const markup = render({ initialCountry: "JP", value: ["JP-13"] });
    expect(markup).toMatch(/value="JP-13"[^>]*disabled/);
    expect(markup).not.toMatch(/value="JP-14"[^>]*disabled/);
  });
});

describe("LocationPicker chips", () => {
  it("renders removable region and whole-country chips with localized labels", () => {
    const markup = render({ value: ["JP-13", "US"], "data-testid": "picker" });
    expect(markup).toContain('aria-label="選んだ勤務地"');
    expect(markup).toMatch(/data-testid="picker-name-JP-13">東京都</);
    expect(markup).toMatch(/data-testid="picker-name-US">アメリカ（全体）</);
    expect(markup).toContain('aria-label="東京都を外す"');
    expect(markup).toContain('aria-label="アメリカ（全体）を外す"');
    expect(markup).toContain('data-testid="picker-remove-JP-13"');
    expect(markup).toContain('data-testid="picker-remove-US"');
  });

  it("the chip's × is the shared ChipRemoveButton with the coarse hit box, inside the chip's pr-1 span (D-209, AC3)", () => {
    const markup = render({ value: ["JP-13"], "data-testid": "picker" });
    const chipAt = markup.indexOf('data-testid="picker-chip-JP-13"');
    const chip = markup.slice(
      markup.lastIndexOf("<span", chipAt),
      markup.indexOf("</button></span>", chipAt) + "</button>".length,
    );
    expect(chip).toContain(" pr-1");
    expect(chip).toMatch(
      /<button type="button" class="coarse-hit-target inline-flex h-4 [^"]*" aria-label="東京都を外す" data-testid="picker-remove-JP-13"><svg[^>]*>.*?<\/svg>外す<\/button>/,
    );
    expect(markup.match(/<button/g)).toHaveLength(1);
  });

  it("renders no chip list when the value is empty", () => {
    expect(render({ "data-testid": "picker" })).not.toContain('data-testid="picker-chips"');
  });

  it("keeps a stored out-of-market region as a raw-code chip", () => {
    const markup = render({ value: ["GB-ENG"], "data-testid": "picker" });
    expect(markup).toMatch(/data-testid="picker-name-GB-ENG">GB-ENG</);
  });
});

describe('LocationPicker granularity="country"', () => {
  it("shows no region tier even for a curated country (JP)", () => {
    const markup = render({ granularity: "country", initialCountry: "JP" });
    expect(markup).not.toContain("地域を選ぶ");
    expect(markup).not.toContain("<optgroup");
  });

  it("names the add action without whole-country wording", () => {
    const markup = render({ granularity: "country", initialCountry: "US" });
    expect(markup).toContain("アメリカを追加");
    expect(markup).not.toContain("（全体）");
  });

  it("chips are bare country names, each removable", () => {
    const markup = render({
      granularity: "country",
      value: ["JP", "US"],
      "data-testid": "picker",
    });
    expect(markup).toMatch(/data-testid="picker-name-JP">日本</);
    expect(markup).toMatch(/data-testid="picker-name-US">アメリカ</);
    expect(markup).toContain('aria-label="日本を外す"');
    expect(markup).not.toContain("（全体）");
  });

  it("preserves the whole-country label for existing consumers at default granularity", () => {
    const markup = render({ value: ["US"], "data-testid": "picker" });
    expect(markup).toMatch(/data-testid="picker-name-US">アメリカ（全体）</);
  });
});

describe("withLocationPreference", () => {
  it("adding a whole country absorbs that country's region entries", () => {
    expect(withLocationPreference(["JP-13", "JP-27", "US"], "JP")).toEqual(["US", "JP"]);
  });

  it("adding a region while its whole country is selected replaces the country in place", () => {
    expect(withLocationPreference(["JP"], "JP-13")).toEqual(["JP-13"]);
    // In place: the region takes the country's position, other entries stay put.
    expect(withLocationPreference(["JP", "US"], "JP-13")).toEqual(["JP-13", "US"]);
  });

  it("duplicates are no-ops (country and region alike)", () => {
    expect(withLocationPreference(["JP"], "JP")).toEqual(["JP"]);
    expect(withLocationPreference(["JP-13"], "JP-13")).toEqual(["JP-13"]);
  });

  it("preserves insertion order", () => {
    expect(withLocationPreference(["US"], "JP-13")).toEqual(["US", "JP-13"]);
    expect(withLocationPreference(["US", "JP-13"], "TW")).toEqual(["US", "JP-13", "TW"]);
  });
});

function expectReplacementInPlace(
  entry: string,
  country: string,
  current: string[],
  next: string[],
) {
  const isReplacement = entry !== country && current.includes(country) && !current.includes(entry);
  if (isReplacement) {
    expect(next.indexOf(entry)).toBe(current.indexOf(country));
  }
}

describe("withLocationPreference properties", () => {
  const countryArb = fc.constantFrom("JP", "US", "CN", "TW");
  const regionArb = fc
    .tuple(countryArb, fc.integer({ min: 1, max: 47 }))
    .map(([country, n]) => `${country}-${n}`);
  const entryArb = fc.oneof(countryArb, regionArb);
  const listArb = fc.array(entryArb, { maxLength: 12 });

  it("both directions resolve: the result never contains a pair of the added entry's country", () => {
    fc.assert(
      fc.property(listArb, entryArb, (current, entry) => {
        const next = withLocationPreference(current, entry);
        const country = entry.slice(0, 2);
        const wholeSelected = next.includes(country);
        const regionsSelected = next.some((kept) => kept !== country && kept.startsWith(country));
        expect(wholeSelected && regionsSelected).toBe(false);
      }),
    );
  });

  it("length discipline: never grows by more than one, never drops the touched entry's meaning", () => {
    fc.assert(
      fc.property(listArb, entryArb, (current, entry) => {
        const next = withLocationPreference(current, entry);
        expect(next.length).toBeLessThanOrEqual(current.length + 1);
        // The added entry (or, for an absorbing country add, the country) is present.
        expect(next).toContain(entry);
      }),
    );
  });

  it("order discipline: entries untouched by the gesture keep their relative order", () => {
    fc.assert(
      fc.property(listArb, entryArb, (current, entry) => {
        const next = withLocationPreference(current, entry);
        const country = entry.slice(0, 2);
        const survivors = current.filter((kept) => next.includes(kept));
        let matched = 0;
        for (const kept of next) if (kept === survivors[matched]) matched += 1;
        expect(matched).toBe(survivors.length);
        // A replacement is in place: the region stands where the country stood.
        expectReplacementInPlace(entry, country, current, next);
      }),
    );
  });
});
