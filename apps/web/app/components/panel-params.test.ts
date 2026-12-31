import { EMPLOYER_DECISION_KINDS } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_PANEL_GRAMMAR,
  panelCanonicalHref,
  panelFetchHref,
  panelOpenHref,
  panelValueOf,
  parsePanelValue,
  STAFF_PANEL_GRAMMAR,
  searchWithPanel,
} from "./panel-params";

const PERSON = "33333333-3333-4333-8333-333333333333";
const REF = "44444444-4444-4444-8444-444444444444";

describe("parsePanelValue round trips", () => {
  it("round-trips bare candidate UUIDs and decision <kind>:<ref> values", () => {
    const candidate = parsePanelValue(PERSON, STAFF_PANEL_GRAMMAR);
    expect(candidate).toEqual({ kind: "candidate", personId: PERSON });
    expect(panelValueOf(candidate as NonNullable<typeof candidate>)).toBe(PERSON);

    const decision = parsePanelValue(`advance:${REF}`, STAFF_PANEL_GRAMMAR);
    expect(decision).toEqual({ kind: "decision", decisionKind: "advance", ref: REF });
    expect(panelValueOf(decision as NonNullable<typeof decision>)).toBe(`advance:${REF}`);
  });

  it("accepts every registered employer decision kind", () => {
    for (const kind of EMPLOYER_DECISION_KINDS) {
      expect(parsePanelValue(`${kind}:${REF}`, STAFF_PANEL_GRAMMAR)).toEqual({
        kind: "decision",
        decisionKind: kind,
        ref: REF,
      });
    }
  });

  it("returns null for invalid values and keeps the panel closed", () => {
    for (const value of [
      null,
      "",
      "not-a-uuid",
      "advance:",
      "advance:not-a-uuid",
      `unknown:${REF}`,
      `:${REF}`,
      // A UUID with a bad version nibble is NOT a candidate id (STRICT).
      "33333333-3333-0333-8333-333333333333",
      `advance:${REF}:extra`,
    ]) {
      expect(parsePanelValue(value, STAFF_PANEL_GRAMMAR), String(value)).toBeNull();
    }
  });
});

describe("candidate realm grammar restricted to registered kind:ref values", () => {
  it("accepts and round-trips all active candidate decision kinds", () => {
    for (const kind of [
      "proposal",
      "agreement",
      "slot",
      "continue",
      "material",
      "frame",
      "match",
    ]) {
      const selection = parsePanelValue(`${kind}:${REF}`, CANDIDATE_PANEL_GRAMMAR);
      expect(selection).toEqual({ kind: "decision", decisionKind: kind, ref: REF });
      expect(panelValueOf(selection as NonNullable<typeof selection>)).toBe(`${kind}:${REF}`);
    }
  });

  it("returns null for bare UUIDs, unknown kinds and invalid refs to keep the panel closed", () => {
    for (const value of [
      // The person form belongs to staff surfaces; candidate surfaces ignore it.
      PERSON,
      `advance:${REF}`,
      `reply:${REF}`,
      `unknown:${REF}`,
      `meet:${REF}`,
      "slot:",
      "slot:not-a-uuid",
      `slot:${REF}:extra`,
      // The derived seats' refs are never row ids (an axis token, a fact's
      // identifier), so a hand-typed panel value for them stays closed —
      // their queue doors navigate to the seat directly.
      "frame:salary",
      "fact:skills",
      "fact:proficiency:typescript",
      "",
      null,
    ]) {
      expect(parsePanelValue(value, CANDIDATE_PANEL_GRAMMAR), String(value)).toBeNull();
    }
  });

  it("keeps the panel closed for the retired meet on both sides", () => {
    expect(parsePanelValue(`meet:${REF}`, CANDIDATE_PANEL_GRAMMAR)).toBeNull();
    expect(parsePanelValue(`meet:${REF}`, STAFF_PANEL_GRAMMAR)).toBeNull();
  });
});

describe("preserving the entire query when composing links (R1)", () => {
  it("adds panel through panelOpenHref while preserving filter, selected, tab, page and endedPage", () => {
    const search = new URLSearchParams(
      "filter=evaluated&selected=a&selected=b&tab=queue&page=2&endedPage=3",
    );
    const href = panelOpenHref("/pools/p-1", search, PERSON);
    const url = new URL(`http://x${href}`);
    expect(url.pathname).toBe("/pools/p-1");
    expect(url.searchParams.getAll("selected")).toEqual(["a", "b"]);
    expect(url.searchParams.get("filter")).toBe("evaluated");
    expect(url.searchParams.get("tab")).toBe("queue");
    expect(url.searchParams.get("page")).toBe("2");
    expect(url.searchParams.get("endedPage")).toBe("3");
    expect(url.searchParams.get("panel")).toBe(PERSON);
    // The original params object is not mutated.
    expect(search.get("panel")).toBeNull();
  });

  it("replaces panel on step and removes it on close in searchWithPanel without changing other parameters", () => {
    const search = new URLSearchParams(`filter=all&panel=${PERSON}`);
    const stepped = searchWithPanel(search, `advance:${REF}`);
    expect(stepped.get("panel")).toBe(`advance:${REF}`);
    expect(stepped.get("filter")).toBe("all");
    const closed = searchWithPanel(search, null);
    expect(closed.get("panel")).toBeNull();
    expect(closed.get("filter")).toBe("all");
  });
});

describe("panelCanonicalHref uses the fetcher URL for deep links (R3)", () => {
  it("maps recruiter decisions to /org/decisions/:kind/:ref and candidates to /candidates/:personId with optional job context", () => {
    expect(panelCanonicalHref({ kind: "decision", decisionKind: "advance", ref: REF })).toBe(
      `/org/decisions/advance/${REF}`,
    );
    expect(panelCanonicalHref({ kind: "candidate", personId: PERSON })).toBe(
      `/candidates/${PERSON}`,
    );
    expect(panelCanonicalHref({ kind: "candidate", personId: PERSON }, REF)).toBe(
      `/candidates/${PERSON}?job=${REF}`,
    );
  });

  it("uses /decisions/ for candidate hosts and /org/decisions/ for staff by default", () => {
    const slot = { kind: "decision", decisionKind: "slot", ref: REF } as const;
    expect(panelCanonicalHref(slot, undefined, "candidate")).toBe(`/decisions/slot/${REF}`);
    const read = new URL(panelFetchHref(slot, undefined, "candidate"), "https://matchwire.invalid");
    expect(read.pathname).toBe(`/decisions/slot/${REF}`);
    expect(Object.fromEntries(read.searchParams)).toEqual({ _panel: "1" });
    // The staff host passes no realm: its own kinds read the staff path.
    const reply = { kind: "decision", decisionKind: "reply", ref: REF } as const;
    expect(panelFetchHref(reply)).toBe(`/org/decisions/reply/${REF}?_panel=1`);
    expect(panelFetchHref({ kind: "candidate", personId: PERSON }, REF)).toBe(
      `/candidates/${PERSON}?job=${REF}&_panel=1`,
    );
  });

  it("maps candidate matches to /search/<jobId> with ?_panel=1 for reads and preserves other kinds and staff URLs", () => {
    const match = { kind: "decision", decisionKind: "match", ref: REF } as const;
    expect(panelCanonicalHref(match, undefined, "candidate")).toBe(`/search/${REF}`);
    expect(panelFetchHref(match, undefined, "candidate")).toBe(`/search/${REF}?_panel=1`);
    for (const decisionKind of ["proposal", "agreement", "slot", "continue"] as const) {
      expect(
        panelCanonicalHref({ kind: "decision", decisionKind, ref: REF }, undefined, "candidate"),
      ).toBe(`/decisions/${decisionKind}/${REF}`);
    }
    // The staff realm has no match kind of its own; the path stays the staff seat.
    expect(panelCanonicalHref(match)).toBe(`/org/decisions/match/${REF}`);
  });
});
