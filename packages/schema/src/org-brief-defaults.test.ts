import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { JobBrief } from "./job-brief";
import {
  composeEffectiveJobBrief,
  EMPTY_ORG_BRIEF_DEFAULTS,
  type JobBriefOrgOverrides,
  jobBriefOrgOverridesSchema,
  lintOrgBriefDefaultsDoc,
  ORG_BRIEF_AVOID_PREFIX,
  ORG_BRIEF_DEFAULT_CATEGORIES,
  ORG_BRIEF_DEFAULT_ROW_TEXT_MAX,
  ORG_BRIEF_DEFAULT_ROWS_MAX,
  type OrgBriefDefaultRow,
  type OrgBriefDefaultsDoc,
  orgBriefDefaultsDocSchema,
  orgBriefDefaultTargetField,
  pruneOrgOverrides,
  resolveOrgDefaultInheritance,
} from "./org-brief-defaults";

let uuidCounter = 0;
function nextUuid(): string {
  uuidCounter += 1;
  return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, "0")}`;
}

function row(category: OrgBriefDefaultRow["category"], text: string): OrgBriefDefaultRow {
  return { id: nextUuid(), category, text };
}

function doc(...rows: OrgBriefDefaultRow[]): OrgBriefDefaultsDoc {
  return { rows };
}

const EMPTY_BRIEF: JobBrief = {
  meetCriteria: null,
  declineCriteria: null,
  salaryLatitude: null,
  talkingPoints: null,
};

describe("orgBriefDefaultsDocSchema (strict document contract)", () => {
  it("parses a full five-category document and trims row text", () => {
    const parsed = orgBriefDefaultsDocSchema.parse({
      rows: [
        { id: nextUuid(), category: "meet", text: "  Meet self-starters  " },
        { id: nextUuid(), category: "decline", text: "Passive attitude" },
        { id: nextUuid(), category: "salary", text: "Negotiable limit based on performance" },
        { id: nextUuid(), category: "talking", text: "Discuss the social impact" },
        { id: nextUuid(), category: "avoid", text: "Pressure through comparisons" },
      ],
    });
    expect(parsed.rows).toHaveLength(5);
    expect(parsed.rows[0]?.text).toBe("Meet self-starters");
  });

  it("accepts the empty document (no defaults) — EMPTY_ORG_BRIEF_DEFAULTS round-trips", () => {
    expect(orgBriefDefaultsDocSchema.parse({ rows: [] })).toEqual({ rows: [] });
    expect(orgBriefDefaultsDocSchema.parse(EMPTY_ORG_BRIEF_DEFAULTS)).toEqual({ rows: [] });
  });

  it("rejects an unknown category, an unknown key, and a non-uuid id", () => {
    expect(() =>
      orgBriefDefaultsDocSchema.parse({
        rows: [{ id: nextUuid(), category: "facts", text: "x" }],
      }),
    ).toThrow();
    expect(() =>
      orgBriefDefaultsDocSchema.parse({
        rows: [{ id: nextUuid(), category: "meet", text: "x", note: "y" }],
      }),
    ).toThrow();
    expect(() => orgBriefDefaultsDocSchema.parse({ rows: [], extra: true })).toThrow();
    expect(() =>
      orgBriefDefaultsDocSchema.parse({ rows: [{ id: "row-1", category: "meet", text: "x" }] }),
    ).toThrow();
  });

  it("bounds row text at 1..500 (after trim) and the document at 50 rows", () => {
    expect(() =>
      orgBriefDefaultsDocSchema.parse({
        rows: [{ id: nextUuid(), category: "meet", text: "   " }],
      }),
    ).toThrow();
    const max = "€".repeat(ORG_BRIEF_DEFAULT_ROW_TEXT_MAX);
    expect(
      orgBriefDefaultsDocSchema.parse({ rows: [{ id: nextUuid(), category: "meet", text: max }] })
        .rows[0]?.text,
    ).toBe(max);
    expect(() =>
      orgBriefDefaultsDocSchema.parse({
        rows: [{ id: nextUuid(), category: "meet", text: `${max} a` }],
      }),
    ).toThrow();
    const many = Array.from({ length: ORG_BRIEF_DEFAULT_ROWS_MAX + 1 }, () => ({
      id: nextUuid(),
      category: "meet" as const,
      text: "x",
    }));
    expect(() => orgBriefDefaultsDocSchema.parse({ rows: many })).toThrow();
    expect(orgBriefDefaultsDocSchema.parse({ rows: many.slice(1) }).rows).toHaveLength(
      ORG_BRIEF_DEFAULT_ROWS_MAX,
    );
  });

  it("rejects duplicate row ids — the override/state reference key must be unambiguous", () => {
    const id = nextUuid();
    expect(() =>
      orgBriefDefaultsDocSchema.parse({
        rows: [
          { id, category: "meet", text: "a" },
          { id, category: "decline", text: "b" },
        ],
      }),
    ).toThrow();
  });
});

describe("orgBriefDefaultTargetField", () => {
  it("maps every category onto its brief field", () => {
    expect(orgBriefDefaultTargetField("meet")).toBe("meetCriteria");
    expect(orgBriefDefaultTargetField("decline")).toBe("declineCriteria");
    expect(orgBriefDefaultTargetField("salary")).toBe("salaryLatitude");
    expect(orgBriefDefaultTargetField("talking")).toBe("talkingPoints");
    expect(orgBriefDefaultTargetField("avoid")).toBe("talkingPoints");
  });
});

describe("jobBriefOrgOverridesSchema (deviation-only override contract)", () => {
  it("parses replace and suppress entries keyed by row uuid", () => {
    const a = nextUuid();
    const b = nextUuid();
    const parsed = jobBriefOrgOverridesSchema.parse({
      [a]: { text: "  Mention side work is available for this job  " },
      [b]: { suppressed: true },
    });
    expect(parsed[a]).toEqual({ text: "Mention side work is available for this job" });
    expect(parsed[b]).toEqual({ suppressed: true });
    expect(jobBriefOrgOverridesSchema.parse({})).toEqual({});
  });

  it("rejects every non-deviation shape — inherited is absence, never a literal", () => {
    const id = nextUuid();
    expect(() => jobBriefOrgOverridesSchema.parse({ [id]: { suppressed: false } })).toThrow();
    expect(() => jobBriefOrgOverridesSchema.parse({ [id]: {} })).toThrow();
    expect(() => jobBriefOrgOverridesSchema.parse({ [id]: { text: "" } })).toThrow();
    expect(() =>
      jobBriefOrgOverridesSchema.parse({ [id]: { text: "x", suppressed: true } }),
    ).toThrow();
    expect(() => jobBriefOrgOverridesSchema.parse({ [id]: { text: "x", extra: true } })).toThrow();
    expect(() => jobBriefOrgOverridesSchema.parse({ "row-1": { text: "x" } })).toThrow();
    expect(() =>
      jobBriefOrgOverridesSchema.parse({
        [id]: { text: "a".repeat(ORG_BRIEF_DEFAULT_ROW_TEXT_MAX + 1) },
      }),
    ).toThrow();
  });
});

function expectAllSuppressedComposesIdentically(authored: JobBrief) {
  const suppressedRow = row("meet", "Common criteria");
  const allSuppressed = composeEffectiveJobBrief(
    doc(suppressedRow),
    { [suppressedRow.id]: { suppressed: true } },
    authored,
  );
  expect(allSuppressed).toEqual(authored);
}

describe("composeEffectiveJobBrief (the composition fold)", () => {
  it("composes rows field-by-field in document order, authored text last, joined by blank lines", () => {
    const meetA = row("meet", "Self-starters");
    const talking = row("talking", "Social impact");
    const avoid = row("avoid", "Pressure through comparisons");
    const meetB = row("meet", "Visits customer sites");
    const authored: JobBrief = {
      ...EMPTY_BRIEF,
      meetCriteria: "This role requires professional Rust experience",
      talkingPoints: "Small team structure",
    };
    const effective = composeEffectiveJobBrief(doc(meetA, talking, avoid, meetB), {}, authored);
    expect(effective.meetCriteria).toBe(
      "Self-starters\n\nVisits customer sites\n\nThis role requires professional Rust experience",
    );
    expect(effective.talkingPoints).toBe(
      `Social impact\n\n${ORG_BRIEF_AVOID_PREFIX}Pressure through comparisons\n\nSmall team structure`,
    );
    expect(effective.declineCriteria).toBeNull();
    expect(effective.salaryLatitude).toBeNull();
  });

  it("substitutes replace overrides (avoid prefix still applies) and excludes suppressed rows", () => {
    const salary = row("salary", "Maximum of 9 million yen");
    const avoid = row("avoid", "Pressure through comparisons");
    const decline = row("decline", "Passive attitude");
    const overrides: JobBriefOrgOverrides = {
      [salary.id]: { text: "Up to 12 million yen for this role" },
      [avoid.id]: { text: "Claim of no overtime" },
      [decline.id]: { suppressed: true },
    };
    const effective = composeEffectiveJobBrief(doc(salary, avoid, decline), overrides, EMPTY_BRIEF);
    expect(effective.salaryLatitude).toBe("Up to 12 million yen for this role");
    expect(effective.talkingPoints).toBe(`${ORG_BRIEF_AVOID_PREFIX}Claim of no overtime`);
    expect(effective.declineCriteria).toBeNull();
  });

  it("returns the authored document byte-for-byte when there are no defaults (version 0 / no rows)", () => {
    const authored: JobBrief = {
      meetCriteria: "Self-starters",
      declineCriteria: null,
      salaryLatitude: "Up to 9 million yen",
      talkingPoints: null,
    };
    const effective = composeEffectiveJobBrief(EMPTY_ORG_BRIEF_DEFAULTS, {}, authored);
    expect(effective).toEqual(authored);
    expect(effective.meetCriteria).toBe(authored.meetCriteria);
    expectAllSuppressedComposesIdentically(authored);
  });

  it("yields all-null for empty inputs", () => {
    expect(composeEffectiveJobBrief(EMPTY_ORG_BRIEF_DEFAULTS, {}, EMPTY_BRIEF)).toEqual(
      EMPTY_BRIEF,
    );
  });

  it("property: every non-suppressed row's effective text appears exactly once; authored stays at the tail", () => {
    const arbRows = fc
      .uniqueArray(fc.integer({ min: 1, max: 999 }), { minLength: 0, maxLength: 12 })
      .chain((markers) =>
        fc.tuple(
          fc.constant(markers),
          fc.array(fc.constantFrom(...ORG_BRIEF_DEFAULT_CATEGORIES), {
            minLength: markers.length,
            maxLength: markers.length,
          }),
          fc.array(
            fc.constantFrom<"inherit" | "replace" | "suppress">("inherit", "replace", "suppress"),
            {
              minLength: markers.length,
              maxLength: markers.length,
            },
          ),
        ),
      );
    fc.assert(
      fc.property(arbRows, fc.boolean(), ([markers, categories, modes], authorMeet) => {
        const rows = markers.map((marker, index) =>
          row(categories[index] ?? "meet", `Principle marker ${marker} applies`),
        );
        const overrides: JobBriefOrgOverrides = {};
        rows.forEach((rowEntry, index) => {
          if (modes[index] === "replace") {
            overrides[rowEntry.id] = { text: `Replacement marker ${markers[index]} only` };
          }
          if (modes[index] === "suppress") overrides[rowEntry.id] = { suppressed: true };
        });
        const authored: JobBrief = {
          ...EMPTY_BRIEF,
          meetCriteria: authorMeet ? "Handwritten marker text" : null,
        };
        const effective = composeEffectiveJobBrief(doc(...rows), overrides, authored);
        const whole = [
          effective.meetCriteria,
          effective.declineCriteria,
          effective.salaryLatitude,
          effective.talkingPoints,
        ]
          .filter((value): value is string => value !== null)
          .join("\n----\n");
        markers.forEach((marker, index) => {
          const mode = modes[index];
          const expected =
            mode === "replace"
              ? `Replacement marker ${marker} only`
              : `Principle marker ${marker} applies`;
          const count = whole.split(expected).length - 1;
          const appearances = mode === "suppress" ? 0 : 1;
          expect(count, `${mode} row must appear ${appearances} time(s)`).toBe(appearances);
        });
        if (authorMeet) {
          expect(effective.meetCriteria?.endsWith("Handwritten marker text")).toBe(true);
        }
      }),
    );
  });
});

describe("pruneOrgOverrides", () => {
  it("drops entries whose row left the document and keeps the rest untouched", () => {
    const kept = row("meet", "a");
    const gone = nextUuid();
    const overrides: JobBriefOrgOverrides = {
      [kept.id]: { text: "b" },
      [gone]: { suppressed: true },
    };
    expect(pruneOrgOverrides(doc(kept), overrides)).toEqual({ [kept.id]: { text: "b" } });
    expect(pruneOrgOverrides(EMPTY_ORG_BRIEF_DEFAULTS, overrides)).toEqual({});
  });
});

describe("resolveOrgDefaultInheritance (the inheritance-state fold)", () => {
  it("assigns inherited/overridden per pinned row in document order", () => {
    const a = row("meet", "a");
    const b = row("decline", "b");
    const c = row("avoid", "c");
    const pinned = doc(a, b, c);
    const { rows } = resolveOrgDefaultInheritance(pinned, pinned, {
      [b.id]: { text: "Replace b only" },
      [c.id]: { suppressed: true },
    });
    expect(rows.map((entry) => [entry.row.id, entry.state])).toEqual([
      [a.id, "inherited"],
      [b.id, "overridden"],
      [c.id, "overridden"],
    ]);
    expect(rows[0]?.override).toBeNull();
    expect(rows[1]?.override).toEqual({ text: "Replace b only" });
    expect(rows[2]?.override).toEqual({ suppressed: true });
  });

  it("returns empty pendingChanges when pinned and current are identical", () => {
    const pinned = doc(row("meet", "a"), row("salary", "b"));
    const resolved = resolveOrgDefaultInheritance(pinned, pinned, {});
    expect(resolved.pendingChanges).toEqual([]);
  });

  it("detects added, removed, and revised rows (a category move is a revision)", () => {
    const unchanged = row("meet", "As is");
    const revised = row("decline", "Old sentence");
    const moved = row("talking", "Same text");
    const removed = row("salary", "Removed row");
    const added = row("avoid", "New row");
    const pinned = doc(unchanged, revised, moved, removed);
    const current = doc(
      unchanged,
      { ...revised, text: "New sentence" },
      { ...moved, category: "avoid" },
      added,
    );
    const { pendingChanges } = resolveOrgDefaultInheritance(pinned, current, {});
    expect(pendingChanges).toEqual([
      {
        kind: "revised",
        rowId: revised.id,
        category: "decline",
        currentText: "Old sentence",
        nextText: "New sentence",
        unaffectedByOverride: false,
      },
      {
        kind: "revised",
        rowId: moved.id,
        category: "avoid",
        currentText: "Same text",
        nextText: "Same text",
        unaffectedByOverride: false,
      },
      {
        kind: "added",
        rowId: added.id,
        category: "avoid",
        currentText: null,
        nextText: "New row",
        unaffectedByOverride: false,
      },
      {
        kind: "removed",
        rowId: removed.id,
        category: "salary",
        currentText: "Removed row",
        nextText: null,
        unaffectedByOverride: false,
      },
    ]);
  });

  it("marks changes an override neutralizes — revised while overridden, removed while suppressed", () => {
    const revisedReplaced = row("meet", "Old a");
    const revisedSuppressed = row("meet", "Old b");
    const removedSuppressed = row("decline", "Old c");
    const removedReplaced = row("decline", "Old d");
    const pinned = doc(revisedReplaced, revisedSuppressed, removedSuppressed, removedReplaced);
    const current = doc(
      { ...revisedReplaced, text: "New a" },
      { ...revisedSuppressed, text: "New b" },
    );
    const { pendingChanges } = resolveOrgDefaultInheritance(pinned, current, {
      [revisedReplaced.id]: { text: "Sentence for this job" },
      [revisedSuppressed.id]: { suppressed: true },
      [removedSuppressed.id]: { suppressed: true },
      [removedReplaced.id]: { text: "Sentence for this job" },
    });
    expect(
      pendingChanges.map((change) => [change.rowId, change.kind, change.unaffectedByOverride]),
    ).toEqual([
      [revisedReplaced.id, "revised", true],
      [revisedSuppressed.id, "revised", true],
      [removedSuppressed.id, "removed", true],
      // A replace override on a REMOVED row is pruned by adoption — the
      // replacement text disappears, so the change does affect this job.
      [removedReplaced.id, "removed", false],
    ]);
  });
});

describe("lintOrgBriefDefaultsDoc (the org-side legal lint fold)", () => {
  it("returns typed violations carrying the row id, the ROW's category, and the lexicon identity", () => {
    const clean = row("meet", "Meet self-starters");
    const dirty = row("decline", "国籍は問わないが年齢制限あり");
    const violations = lintOrgBriefDefaultsDoc(doc(clean, dirty));
    expect(violations).toEqual([
      { rowId: dirty.id, category: "decline", entryId: "nationality-ja", expression: "国籍" },
      {
        rowId: dirty.id,
        category: "decline",
        entryId: "age-restriction-ja",
        expression: "年齢制限",
      },
    ]);
  });

  it("orders deterministically: document order first, match position within a row", () => {
    const second = row("avoid", "宗教の話題");
    const first = row("talking", "既婚か未婚かを聞く");
    const violations = lintOrgBriefDefaultsDoc(doc(first, second));
    expect(violations.map((violation) => violation.entryId)).toEqual([
      "marital-ja",
      "marital-ja",
      "religion-ja",
    ]);
    expect(violations.map((violation) => violation.rowId)).toEqual([first.id, first.id, second.id]);
  });

  it("returns the empty list for a clean document (the empty document included)", () => {
    expect(lintOrgBriefDefaultsDoc(EMPTY_ORG_BRIEF_DEFAULTS)).toEqual([]);
    expect(
      lintOrgBriefDefaultsDoc(
        doc(
          row("salary", "Negotiable limit based on performance"),
          row("meet", "An honest person"),
        ),
      ),
    ).toEqual([]);
  });
});
