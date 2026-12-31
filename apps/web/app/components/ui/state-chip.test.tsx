import type { CandidacyState } from "@matchwire/schema";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { candidacyStateLabels } from "../candidacy-labels";
import {
  RECORD_MARKER_CLASS,
  RECORD_TONE_CLASSES,
  StateChip,
  type StateChipTone,
} from "./state-chip";

// Render with the Japanese catalog used by label assertions.
const render = (node: ReactElement) =>
  renderToStaticMarkup(<I18nextProvider i18n={jaTestInstance()}>{node}</I18nextProvider>);
const CANDIDACY_STATE_LABELS = candidacyStateLabels(jaTestInstance().t);

/**
 * Mirrors the state-design table row by row: catalog label, tone, and marker.
 * `accepted` is the sole recorded state; withdrawn and declined are weak and
 * marker-free. Amber class names stay in the allowlisted implementation file.
 */

type MarkerKind = "outline" | "filled" | "none";

/** Direct test representation of the design table's surface and marker columns. */
const S5_TABLE: Record<
  CandidacyState,
  { surface: string; marker: MarkerKind; record?: true; weak?: true }
> = {
  applied: { surface: "bg-ink-tint", marker: "outline" },
  screening_passed: { surface: "bg-ink-tint", marker: "outline" },
  interviewing: { surface: "bg-ink-tint", marker: "outline" },
  offered: { surface: "bg-wire-tint", marker: "filled" },
  accepted: { surface: "", marker: "filled", record: true },
  converted: { surface: "bg-wire-tint", marker: "filled" },
  withdrawn: { surface: "border-border-soft", marker: "none", weak: true },
  declined: { surface: "border-border-soft", marker: "none", weak: true },
};

const ALL_STATES = Object.keys(S5_TABLE) as CandidacyState[];

function renderState(state: CandidacyState): string {
  return render(<StateChip state={state} />);
}

describe("StateChip (candidacy arm)", () => {
  it("covers every CandidacyState with the §5 label, tone and marker", () => {
    // Guard the guard: emptied constants would turn the loops below into
    // no-ops while accepted silently lost its §9-① record face.
    expect(RECORD_TONE_CLASSES.length).toBeGreaterThan(0);
    expect(RECORD_MARKER_CLASS.length).toBeGreaterThan(0);
    for (const state of ALL_STATES) {
      const row = S5_TABLE[state];
      const markup = renderState(state);
      // Labels must come from the canonical label module.
      expect(markup).toContain(CANDIDACY_STATE_LABELS[state]);
      if (row.surface !== "") expect(markup).toContain(row.surface);
      if (row.weak === true) expect(markup).toContain("text-fg-muted");
      // Markers are outlined dot, filled dot, or absent.
      if (row.marker === "outline") expect(markup).toContain("border-current");
      if (row.marker === "none") expect(markup).not.toContain("size-2");
      if (row.marker === "filled") expect(markup).toContain("size-2");
      // Only `accepted` may use the recorded-state amber treatment.
      for (const recordClass of RECORD_TONE_CLASSES) {
        if (row.record === true) expect(markup).toContain(recordClass);
        else expect(markup).not.toContain(recordClass);
      }
      if (row.record === true) {
        expect(markup).toContain(`rounded-full ${RECORD_MARKER_CLASS}"`);
        expect(markup).toContain("text-fg");
      } else {
        expect(markup).not.toContain(RECORD_MARKER_CLASS);
      }
    }
  });

  it("renders the wire dot for non-record filled markers", () => {
    expect(renderState("offered")).toContain('rounded-full bg-wire"');
  });
});

describe("StateChip (generic arm)", () => {
  const TONES: StateChipTone[] = ["progress", "active", "record", "closed"];

  it("renders all four tones with children as the label", () => {
    for (const tone of TONES) {
      const markup = render(<StateChip tone={tone}>{`Status: ${tone}`}</StateChip>);
      expect(markup).toContain(`Status: ${tone}`);
    }
  });

  it("marker=false suppresses the dot", () => {
    const markup = render(
      <StateChip tone="active" marker={false}>
        In progress
      </StateChip>,
    );
    expect(markup).not.toContain("size-2");
  });

  it("uses the allowed amber classes for the record tone", () => {
    const markup = render(<StateChip tone="record">Confirmed</StateChip>);
    for (const recordClass of RECORD_TONE_CLASSES) {
      expect(markup).toContain(recordClass);
    }
  });
});
