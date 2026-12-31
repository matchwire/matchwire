import { type DesiredSalaryRow, FULL_OFFICE_FREQUENCY } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  effectiveConditions,
  facetsProjection,
  familyTokens,
  legacySearchRedirect,
  paramsAfterFamilyEdit,
  parseSearchOverlay,
  paramsWithInterpretation,
  paramsWithoutFamily,
  paramsWithoutOverrides,
  paramsWithPage,
  paramsWithTab,
  type SavedConditions,
} from "./search-params";

/**
 * The URL override layer is tested as pure parse → effective conditions → chip
 * state → URL rebuild functions. A location override that removes a saved
 * currency must not create a phantom salary chip, and removing the salary
 * override returns to the pruned baseline.
 */

const OCC = "00000000-0000-4000-8000-00000000e001";

const SAVED: SavedConditions = {
  occupationIds: [OCC],
  locations: ["JP-13"],
  salaryRows: [{ currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" }],
  officeFrequency: { min: "remote_only", max: "office_1_2_days" },
  employmentTypes: ["FULL_TIME", "CONTRACTOR"],
};

const params = (query: string) => new URLSearchParams(query);

describe("parseSearchOverlay", () => {
  it("no parameters = the default view (every family absent, tab browse)", () => {
    const overlay = parseSearchOverlay(params(""));
    expect(overlay).not.toBeNull();
    expect(overlay?.occ).toBeUndefined();
    expect(overlay?.loc).toBeUndefined();
    expect(overlay?.sal).toBeUndefined();
    expect(overlay?.office).toBeUndefined();
    expect(overlay?.emp).toEqual([]);
    expect(overlay?.q).toBe("");
    expect(overlay?.tab).toBe("browse");
    expect(overlay?.page).toBe(1);
  });

  it("parses the full vocabulary (occ/loc/sal/office/emp/q/page)", () => {
    const overlay = parseSearchOverlay(
      params(
        `occ=${encodeURIComponent(OCC)}&loc=JP&loc=US-CA&sal=JPY:6000000&sal=USD:100000` +
          "&office=remote_only..office_1_2_days&emp=FULL_TIME&q=%20platform%20&page=3",
      ),
    );
    expect(overlay).toEqual({
      occ: [OCC],
      loc: ["JP", "US-CA"],
      sal: [
        { currency: "JPY", min: 6_000_000, unit: "YEAR" },
        { currency: "USD", min: 100_000, unit: "YEAR" },
      ],
      office: { min: "remote_only", max: "office_1_2_days" },
      emp: ["FULL_TIME"],
      skl: [],
      q: "platform",
      tab: "browse",
      page: 3,
    });
  });

  it("`<name>=` (one empty value) is the explicit clear; office= is the whole scale spelled empty (never 400)", () => {
    const overlay = parseSearchOverlay(params("occ=&loc=&sal=&office="));
    expect(overlay?.occ).toEqual([]);
    expect(overlay?.loc).toEqual([]);
    expect(overlay?.sal).toEqual([]);
    expect(overlay?.office).toEqual(FULL_OFFICE_FREQUENCY);
    expect(overlay?.office).toEqual({ min: "remote_only", max: "office_daily" });
  });

  it("`emp=` (explicit clear) ≡ absent — both read the saved employment types (the band never writes an empty set)", () => {
    expect(parseSearchOverlay(params("emp="))?.emp).toEqual([]);
    expect(parseSearchOverlay(params(""))?.emp).toEqual([]);
  });

  it("rejects malformed tokens (400): unknown vocabulary, type mismatch, empty-among-values", () => {
    for (const query of [
      "loc=tokyo",
      "loc=JP-13&loc=",
      "sal=banana",
      "sal=jpy:100",
      "sal=JPY:1.5",
      "sal=JPY:1&sal=JPY:2", // duplicate currency
      "office=remote_only", // not a range
      "office=office_daily..remote_only", // min > max
      "office=a..b",
      "emp=FREELANCE",
      "occ=not-a-uuid",
    ]) {
      expect(parseSearchOverlay(params(query)), query).toBeNull();
    }
  });

  it("skl: repeat, spellings verbatim, same-key duplicates keep the first spelling, `skl=` ≡ absent", () => {
    const parsed = parseSearchOverlay(params("skl=Go&skl=Kubernetes&skl=%20go%20&skl=ＧＯ"));
    expect(parsed?.skl).toEqual(["Go", "Kubernetes"]);
    expect(parseSearchOverlay(params(""))?.skl).toEqual([]);
    // No saved baseline: the explicit clear has nothing to clear back to.
    expect(parseSearchOverlay(params("skl="))?.skl).toEqual([]);
  });

  it("skl rejects (400) an empty value among values, a blank token, and a token over the SHORT ceiling", () => {
    expect(parseSearchOverlay(params("skl=Go&skl="))).toBeNull();
    expect(parseSearchOverlay(params("skl=%20%20"))).toBeNull();
    expect(parseSearchOverlay(params(`skl=${"a".repeat(257)}`))).toBeNull();
  });

  it("accepts the interests lens and normalizes unknown tabs to browse", () => {
    expect(parseSearchOverlay(params("tab=interests"))?.tab).toBe("interests");
    expect(parseSearchOverlay(params("tab=nonsense"))?.tab).toBe("browse");
    expect(parseSearchOverlay(params("tab="))?.tab).toBe("browse");
  });
});

describe("paramsWithTab toggles tab and drops only the pagination position", () => {
  it("keeps the overlay + q, drops the page position; browse is spelled by absence (canonical form)", () => {
    const current = params("q=platform&loc=JP-13&sal=&emp=FULL_TIME&page=2");
    const toInterests = paramsWithTab(current, "interests");
    expect(toInterests.get("tab")).toBe("interests");
    expect(toInterests.has("page")).toBe(false);
    expect(toInterests.get("q")).toBe("platform");
    expect(toInterests.get("loc")).toBe("JP-13");
    expect(toInterests.get("sal")).toBe("");
    expect(toInterests.get("emp")).toBe("FULL_TIME");
    const backToBrowse = paramsWithTab(toInterests, "browse");
    expect(backToBrowse.has("tab")).toBe(false);
    expect(backToBrowse.has("page")).toBe(false);
    const withoutPage = new URLSearchParams(current);
    withoutPage.delete("page");
    expect(backToBrowse.toString()).toBe(withoutPage.toString());
  });
});

describe("effectiveConditions override layering", () => {
  it("default view: the saved frame verbatim, no chips", () => {
    const overlay = parseSearchOverlay(params(""));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(effective.frame.occupations).toEqual([OCC]);
    expect(effective.frame.locations).toEqual(["JP-13"]);
    expect(effective.salaryRows).toEqual(SAVED.salaryRows);
    expect(effective.officeFrequency).toEqual(SAVED.officeFrequency);
    expect(effective.anyOverride).toBe(false);
  });

  it("a family's parameter replaces that family WHOLLY and lights its chip", () => {
    const overlay = parseSearchOverlay(params("loc=US-CA"));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(effective.locations).toEqual(["US-CA"]);
    expect(effective.overridden.loc).toBe(true);
    expect(effective.overridden.occ).toBe(false);
    expect(effective.anyOverride).toBe(true);
  });

  it("explicit clear (`loc=`) = no location condition — an override, not the baseline", () => {
    const overlay = parseSearchOverlay(params("loc="));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(effective.locations).toEqual([]);
    expect(effective.overridden.loc).toBe(true);
  });

  it("a location override that prunes the saved currency leaves the salary chip off because pruned rows are the baseline", () => {
    // US-CA sees USD — the saved JPY row is pruned from the baseline.
    const overlay = parseSearchOverlay(params("loc=US-CA"));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(effective.salaryBaseline).toEqual([]);
    expect(effective.salaryRows).toEqual([]);
    expect(effective.overridden.sal).toBe(false);
  });

  it("salary chip activates only when effective rows differ from the pruned baseline restored on removal", () => {
    const overlay = parseSearchOverlay(params("loc=US-CA&sal=USD:120000"));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(effective.overridden.sal).toBe(true);
    // × removes `sal` → the view re-derives the pruned baseline ([]).
    const reverted = parseSearchOverlay(
      paramsWithoutFamily(params("loc=US-CA&sal=USD:120000"), "sal"),
    );
    if (reverted === null) throw new Error("unreachable");
    expect(effectiveConditions(SAVED, reverted).salaryRows).toEqual([]);
  });

  it("a sal parameter equal to the baseline tokens does not light the chip (deep-link canonical honesty)", () => {
    // Same currency+min as saved (max is not URL-expressible; the baseline
    // keeps it, so the effective rows differ in max and the chip lights).
    const overlay = parseSearchOverlay(params("sal=JPY:6000000"));
    if (overlay === null) throw new Error("unreachable");
    expect(effectiveConditions(SAVED, overlay).overridden.sal).toBe(true);
    // Without a saved max the same deep link is byte-equal to the baseline.
    const savedNoMax: SavedConditions = {
      ...SAVED,
      salaryRows: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
    };
    expect(effectiveConditions(savedNoMax, overlay).overridden.sal).toBe(false);
  });

  it("office override + emp filter light their chips; office= is the whole scale (all modes) over a saved range", () => {
    const overlay = parseSearchOverlay(params("office=&emp=INTERN"));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(effective.officeFrequency).toEqual(FULL_OFFICE_FREQUENCY);
    expect(effective.frame.officeModes).toEqual({ none: true, hybrid: true, full: true });
    expect(effective.overridden.office).toBe(true);
    expect(effective.overridden.emp).toBe(true);
    expect(effective.employmentTypes).toEqual(["INTERN"]);
  });

  it("no saved office range: the reading value stays undefined, the whole scale is NOT an override, and a single step is", () => {
    const unsaved: SavedConditions = { ...SAVED, officeFrequency: undefined };
    const plain = parseSearchOverlay(params(""));
    if (plain === null) throw new Error("unreachable");
    expect(effectiveConditions(unsaved, plain).officeFrequency).toBeUndefined();
    expect(effectiveConditions(unsaved, plain).overridden.office).toBe(false);
    // The band returning to the whole scale spells the baseline: no chip, same count.
    const whole = parseSearchOverlay(params("office=remote_only..office_daily"));
    if (whole === null) throw new Error("unreachable");
    expect(effectiveConditions(unsaved, whole).overridden.office).toBe(false);
    expect(effectiveConditions(unsaved, whole).frame.officeModes).toEqual(
      effectiveConditions(unsaved, plain).frame.officeModes,
    );
    const single = parseSearchOverlay(params("office=office_1_2_days..office_1_2_days"));
    if (single === null) throw new Error("unreachable");
    expect(effectiveConditions(unsaved, single).overridden.office).toBe(true);
    // The baseline tokens of a person with no saved value spell the whole scale, so the band's
    // return to it removes the family from the URL.
    expect(
      paramsAfterFamilyEdit(
        params("office=office_1_2_days..office_1_2_days"),
        "office",
        familyTokens("office", { officeFrequency: FULL_OFFICE_FREQUENCY }),
        familyTokens("office", { officeFrequency: unsaved.officeFrequency }),
      ).has("office"),
    ).toBe(false);
  });

  it("emp absent reads the SAVED employment types as the baseline — no chip, no override", () => {
    const overlay = parseSearchOverlay(params(""));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(effective.employmentTypes).toEqual(["FULL_TIME", "CONTRACTOR"]);
    expect(effective.overridden.emp).toBe(false);
    expect(effective.anyOverride).toBe(false);
  });

  it("the frame's employment arm is the effective types in the condition spelling: saved subset, override, every type = []", () => {
    const absent = parseSearchOverlay(params(""));
    if (absent === null) throw new Error("unreachable");
    expect(effectiveConditions(SAVED, absent).frame.employmentTypes).toEqual([
      "FULL_TIME",
      "CONTRACTOR",
    ]);
    const intern = parseSearchOverlay(params("emp=INTERN"));
    if (intern === null) throw new Error("unreachable");
    expect(effectiveConditions(SAVED, intern).frame.employmentTypes).toEqual(["INTERN"]);
    const every = parseSearchOverlay(
      params("emp=INTERN&emp=TEMPORARY&emp=CONTRACTOR&emp=PART_TIME&emp=FULL_TIME"),
    );
    if (every === null) throw new Error("unreachable");
    expect(effectiveConditions(SAVED, every).frame.employmentTypes).toEqual([]);
    expect(
      effectiveConditions({ ...SAVED, employmentTypes: [] }, absent).frame.employmentTypes,
    ).toEqual([]);
  });

  it("an emp deep link equal to the saved SET (any order) does not light the chip; a different set does", () => {
    const same = parseSearchOverlay(params("emp=CONTRACTOR&emp=FULL_TIME"));
    if (same === null) throw new Error("unreachable");
    expect(effectiveConditions(SAVED, same).overridden.emp).toBe(false);
    const other = parseSearchOverlay(params("emp=INTERN"));
    if (other === null) throw new Error("unreachable");
    expect(effectiveConditions(SAVED, other).overridden.emp).toBe(true);
  });

  it("skl: chosen = overridden (no saved value, ADR-0242); the frame keeps its five arms", () => {
    const none = parseSearchOverlay(params(""));
    if (none === null) throw new Error("unreachable");
    const quiet = effectiveConditions(SAVED, none);
    expect(quiet.skills).toEqual([]);
    expect(quiet.overridden.skl).toBe(false);
    expect(quiet.anyOverride).toBe(false);
    const chosen = parseSearchOverlay(params("skl=Go&skl=Kubernetes"));
    if (chosen === null) throw new Error("unreachable");
    const lit = effectiveConditions(SAVED, chosen);
    expect(lit.skills).toEqual(["Go", "Kubernetes"]);
    expect(lit.overridden.skl).toBe(true);
    expect(lit.anyOverride).toBe(true);
    // Skills are not a frame arm: the frame is identical with and without them.
    expect(lit.frame).toEqual(quiet.frame);
  });

  it("no saved employment types: the baseline is [] (no selection, no condition) and nothing lights", () => {
    const overlay = parseSearchOverlay(params(""));
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions({ ...SAVED, employmentTypes: [] }, overlay);
    expect(effective.employmentTypes).toEqual([]);
    expect(effective.overridden.emp).toBe(false);
  });
});

describe("URL rebuild from band and chip edits", () => {
  const baseline = (family: "occ" | "loc" | "sal" | "office" | "emp" | "skl") =>
    familyTokens(family, {
      occupationIds: SAVED.occupationIds,
      locations: SAVED.locations,
      salaryRows: SAVED.salaryRows,
      officeFrequency: SAVED.officeFrequency,
      employmentTypes: SAVED.employmentTypes,
      // Skills have no saved value: the baseline is always empty.
      skills: [],
    });

  it("a band edit writes the family and drops the page position", () => {
    const next = paramsAfterFamilyEdit(params("q=x&page=3"), "loc", ["US-CA"], baseline("loc"));
    expect(next.getAll("loc")).toEqual(["US-CA"]);
    expect(next.has("page")).toBe(false);
    expect(next.get("q")).toBe("x");
  });

  it("editing a family back to its baseline removes the params (canonical form — chip goes out)", () => {
    const next = paramsAfterFamilyEdit(params("loc=US-CA"), "loc", ["JP-13"], baseline("loc"));
    expect(next.has("loc")).toBe(false);
  });

  it("emptying a family with a non-empty baseline writes the explicit clear `<name>=`", () => {
    const next = paramsAfterFamilyEdit(params(""), "loc", [], baseline("loc"));
    expect(next.getAll("loc")).toEqual([""]);
  });

  it("emp: the saved SET (any order) removes the params; a subset writes it; an empty set never writes `emp=`", () => {
    const back = paramsAfterFamilyEdit(
      params("emp=INTERN"),
      "emp",
      ["CONTRACTOR", "FULL_TIME"],
      baseline("emp"),
    );
    expect(back.has("emp")).toBe(false);
    const subset = paramsAfterFamilyEdit(params(""), "emp", ["FULL_TIME"], baseline("emp"));
    expect(subset.getAll("emp")).toEqual(["FULL_TIME"]);
    // The band refuses the empty set, and `emp=` reads as the baseline anyway.
    const emptied = paramsAfterFamilyEdit(params("emp=FULL_TIME"), "emp", [], baseline("emp"));
    expect(emptied.has("emp")).toBe(false);
  });

  it("skl: a band edit writes the spellings; emptying the band removes the family and never writes `skl=`", () => {
    const chosen = paramsAfterFamilyEdit(params("q=x&page=2"), "skl", ["Go", "Kubernetes"], []);
    expect(chosen.getAll("skl")).toEqual(["Go", "Kubernetes"]);
    expect(chosen.has("page")).toBe(false);
    const emptied = paramsAfterFamilyEdit(
      params("skl=Go&skl=Kubernetes"),
      "skl",
      [],
      baseline("skl"),
    );
    expect(emptied.has("skl")).toBe(false);
    expect(emptied.toString()).toBe("");
    // The chip's × drops the family too.
    expect(paramsWithoutFamily(params("skl=Go&loc=US-CA"), "skl").toString()).toBe("loc=US-CA");
  });

  it("reset to preferences removes condition and page and preserves q and tab", () => {
    const next = paramsWithoutOverrides(
      params("q=platform&tab=browse&loc=US-CA&sal=USD:1&office=&emp=FULL_TIME&page=2"),
    );
    expect([...next.keys()].sort()).toEqual(["q", "tab"]);
    expect(next.get("q")).toBe("platform");
  });

  it("reset to preferences drops skl with the other filter families", () => {
    expect(paramsWithoutOverrides(params("skl=Go&emp=FULL_TIME&q=x")).toString()).toBe("q=x");
  });

  it("paramsWithPage sets page=N, omits page for the first page and preserves overrides and q", () => {
    const second = paramsWithPage(params("q=x&loc=JP-13"), 2);
    expect(second.get("page")).toBe("2");
    expect(second.get("q")).toBe("x");
    expect(second.get("loc")).toBe("JP-13");
    const first = paramsWithPage(second, 1);
    expect(first.has("page")).toBe(false);
    expect(first.toString()).toBe("q=x&loc=JP-13");
    expect(paramsWithPage(params("page=5"), 0).has("page")).toBe(false);
  });

  it("parseSearchOverlay reads page: absent, non-numeric, 0 and negative are 1; a number is itself; an old cursor is ignored", () => {
    expect(parseSearchOverlay(params(""))?.page).toBe(1);
    expect(parseSearchOverlay(params("page=abc"))?.page).toBe(1);
    expect(parseSearchOverlay(params("page=0"))?.page).toBe(1);
    expect(parseSearchOverlay(params("page=-2"))?.page).toBe(1);
    expect(parseSearchOverlay(params("page="))?.page).toBe(1);
    expect(parseSearchOverlay(params("page=3"))?.page).toBe(3);
    const stale = parseSearchOverlay(params("cursor=abc&cursor="));
    expect(stale).not.toBeNull();
    expect(stale?.page).toBe(1);
  });
});

describe("legacySearchRedirect", () => {
  it("maps employmentType/jobLocation/minBaseSalary to emp/loc/sal=JPY:<min>, preserving q", () => {
    const target = legacySearchRedirect(
      new URL(
        "https://app.example/search?employmentType=FULL_TIME&jobLocation=JP-13&minBaseSalary=6000000&q=python",
      ),
    );
    expect(target).not.toBeNull();
    const next = new URL(`https://app.example${target}`);
    expect(next.pathname).toBe("/search");
    expect(next.searchParams.getAll("emp")).toEqual(["FULL_TIME"]);
    expect(next.searchParams.getAll("loc")).toEqual(["JP-13"]);
    expect(next.searchParams.getAll("sal")).toEqual(["JPY:6000000"]);
    expect(next.searchParams.get("q")).toBe("python");
    expect(next.searchParams.has("employmentType")).toBe(false);
    expect(next.searchParams.has("jobLocation")).toBe(false);
    expect(next.searchParams.has("minBaseSalary")).toBe(false);
  });

  it("returns null when no legacy name is present (no redirect loop)", () => {
    expect(legacySearchRedirect(new URL("https://app.example/search?q=python&loc=JP"))).toBeNull();
    expect(legacySearchRedirect(new URL("https://app.example/search"))).toBeNull();
  });
});

describe("exact copy of facetsProjection", () => {
  it("projects every axis, including country locations and multi-currency rows", () => {
    const overlay = parseSearchOverlay(
      params("loc=JP&loc=US-CA&sal=JPY:6000000&sal=USD:100000&emp=FULL_TIME"),
    );
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(SAVED, overlay);
    expect(facetsProjection(effective)).toEqual({
      occupations: [OCC],
      jobLocation: ["JP", "US-CA"],
      minBaseSalaries: [
        { currency: "JPY", min: 6_000_000 },
        { currency: "USD", min: 100_000 },
      ],
      // `remote_only..office_1_2_days` admits full-remote and hybrid postings, not daily-office postings.
      officeModes: ["hybrid", "full"],
      employmentType: ["FULL_TIME"],
    });
  });

  it("skl projects as the ALL-OF skills facet; no skills = no facet key", () => {
    const chosen = parseSearchOverlay(params("skl=Go&skl=Kubernetes"));
    if (chosen === null) throw new Error("unreachable");
    expect(facetsProjection(effectiveConditions(SAVED, chosen)).skills).toEqual([
      "Go",
      "Kubernetes",
    ]);
    const none = parseSearchOverlay(params(""));
    if (none === null) throw new Error("unreachable");
    expect(facetsProjection(effectiveConditions(SAVED, none))).not.toHaveProperty("skills");
  });

  it("no-condition axes project to NO facet (empty frame → {} — never a match-nothing filter)", () => {
    const overlay = parseSearchOverlay(params("occ=&loc=&sal=&office="));
    if (overlay === null) throw new Error("unreachable");
    // No saved employment types = no employment facet …
    const effective = effectiveConditions({ ...SAVED, employmentTypes: [] }, overlay);
    expect(facetsProjection(effective)).toEqual({});
    // … and so is every type (the SQL arm's twin: all = none, undisclosed included).
    const every = parseSearchOverlay(
      params(
        "occ=&loc=&sal=&office=&emp=FULL_TIME&emp=PART_TIME&emp=CONTRACTOR&emp=TEMPORARY&emp=INTERN",
      ),
    );
    if (every === null) throw new Error("unreachable");
    expect(facetsProjection(effectiveConditions(SAVED, every))).toEqual({});
    // The saved types themselves DO project (the default view's free-word search narrows like browse).
    expect(facetsProjection(effectiveConditions(SAVED, overlay)).employmentType).toEqual([
      "FULL_TIME",
      "CONTRACTOR",
    ]);
  });
});

describe("familyTokens — the URL spelling of each family", () => {
  it("spells sal as <ISO4217>:<min> (max is deliberately not URL-expressible)", () => {
    const rows: DesiredSalaryRow[] = [{ currency: "JPY", min: 1, max: 2, unit: "YEAR" }];
    expect(familyTokens("sal", { salaryRows: rows })).toEqual(["JPY:1"]);
  });

  it("spells skl as the chosen spellings verbatim (the predicate normalizes, the URL does not)", () => {
    expect(familyTokens("skl", { skills: ["Go", "Kubernetes"] })).toEqual(["Go", "Kubernetes"]);
    expect(familyTokens("skl", {})).toEqual([]);
  });

  it("spells office as <min>..<max>, and no saved value as the whole scale's token", () => {
    expect(
      familyTokens("office", { officeFrequency: { min: "remote_only", max: "office_1_2_days" } }),
    ).toEqual(["remote_only..office_1_2_days"]);
    expect(familyTokens("office", { officeFrequency: undefined })).toEqual([
      "remote_only..office_daily",
    ]);
  });
});

describe("paramsWithInterpretation", () => {
  const interpreted = (
    families: Parameters<typeof paramsWithInterpretation>[1]["families"],
    residual = "",
  ) => ({
    families,
    residual,
  });

  it("wholly replaces each interpreted family, keeps the others' overrides, drops the page", () => {
    const current = params(
      "occ=00000000-0000-4000-8000-00000000000d&loc=JP-13&emp=FULL_TIME&page=2&tab=browse",
    );
    const next = paramsWithInterpretation(
      current,
      interpreted({
        locations: ["JP-27"],
        salaries: [{ currency: "JPY", min: 6_000_000 }],
      }),
    );
    expect(next.getAll("loc")).toEqual(["JP-27"]);
    expect(next.getAll("sal")).toEqual(["JPY:6000000"]);
    // Families the interpretation did not speak keep their current override.
    expect(next.getAll("occ")).toEqual(["00000000-0000-4000-8000-00000000000d"]);
    expect(next.getAll("emp")).toEqual(["FULL_TIME"]);
    expect(next.has("page")).toBe(false);
  });

  it("q becomes the residual (dropped when empty); tab survives", () => {
    const current = params("q=old+words&tab=interests");
    const withResidual = paramsWithInterpretation(
      current,
      interpreted({ officeFrequency: { min: "remote_only", max: "remote_only" } }, "Payments"),
    );
    expect(withResidual.get("q")).toBe("Payments");
    expect(withResidual.getAll("office")).toEqual(["remote_only..remote_only"]);
    expect(withResidual.get("tab")).toBe("interests");
    const noResidual = paramsWithInterpretation(current, interpreted({ locations: ["US"] }));
    expect(noResidual.get("q")).toBeNull();
  });

  it("skills replace `skl` with the vocabulary's spellings; an interpretation that does not speak skills keeps the current `skl` override", () => {
    const current = params("skl=Rust&loc=JP-13");
    const spoken = paramsWithInterpretation(
      current,
      interpreted({ skills: ["Go", "Kubernetes"], locations: ["JP-27"] }),
    );
    expect(spoken.getAll("skl")).toEqual(["Go", "Kubernetes"]);
    expect(spoken.getAll("loc")).toEqual(["JP-27"]);
    const silent = paramsWithInterpretation(current, interpreted({ locations: ["JP-27"] }));
    expect(silent.getAll("skl")).toEqual(["Rust"]);
  });

  it("employment and occupations replace as repeated tokens", () => {
    const next = paramsWithInterpretation(
      params("emp=FULL_TIME"),
      interpreted({
        occupations: ["http://example.com/sre"],
        employment: ["CONTRACTOR", "TEMPORARY"],
      }),
    );
    expect(next.getAll("occ")).toEqual(["http://example.com/sre"]);
    expect(next.getAll("emp")).toEqual(["CONTRACTOR", "TEMPORARY"]);
  });
});
