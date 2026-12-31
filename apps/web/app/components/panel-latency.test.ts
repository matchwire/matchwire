import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginPanelMeasure,
  createPendingGraceMachine,
  endPanelMeasure,
  PANEL_LATENCY_BUDGET_MS,
  type PendingGracePhase,
} from "./panel-latency";

describe("createPendingGraceMachine (AC1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function record(): {
    phases: PendingGracePhase[];
    machine: ReturnType<typeof createPendingGraceMachine>;
  } {
    const phases: PendingGracePhase[] = [];
    const machine = createPendingGraceMachine(PANEL_LATENCY_BUDGET_MS, (phase) =>
      phases.push(phase),
    );
    return { phases, machine };
  }

  it("stays hidden one millisecond before the threshold and appears exactly at it", () => {
    const { phases, machine } = record();
    machine.setPending(true);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(["visible"]);
  });

  it("never appears if content arrives within the delay", () => {
    const { phases, machine } = record();
    machine.setPending(true);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    machine.setPending(false);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS * 2);
    expect(phases).toEqual([]);
  });

  it("hides immediately when content arrives after becoming visible", () => {
    const { phases, machine } = record();
    machine.setPending(true);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS);
    machine.setPending(false);
    expect(phases).toEqual(["visible", "hidden"]);
  });

  it("resets elapsed time and requires the full delay for the next pending state", () => {
    const { phases, machine } = record();
    machine.setPending(true);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    machine.reset();
    machine.setPending(true);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(["visible"]);
  });

  it("immediately hides visible progress on reset", () => {
    const { phases, machine } = record();
    machine.setPending(true);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS);
    machine.reset();
    expect(phases).toEqual(["visible", "hidden"]);
  });

  it("keeps the original timer across repeated pending notifications", () => {
    const { phases, machine } = record();
    machine.setPending(true);
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    machine.setPending(true);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(["visible"]);
  });

  it("cancels pending timing on disposal", () => {
    const { phases, machine } = record();
    machine.setPending(true);
    machine.dispose();
    vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS * 2);
    expect(phases).toEqual([]);
  });
});

describe("panel measures", () => {
  afterEach(() => {
    performance.clearMarks();
    performance.clearMeasures();
  });

  it("records one measurement from begin to end and clears marks", () => {
    beginPanelMeasure("mw:panel:step");
    endPanelMeasure("mw:panel:step");
    expect(performance.getEntriesByName("mw:panel:step", "measure")).toHaveLength(1);
    expect(performance.getEntriesByName("mw:panel:step:start", "mark")).toHaveLength(0);
  });

  it("ignores end without begin", () => {
    endPanelMeasure("mw:panel:advance");
    expect(performance.getEntriesByName("mw:panel:advance", "measure")).toHaveLength(0);
  });

  it("discards unfinished advance marks when starting a step to prevent incorrect measurements", () => {
    beginPanelMeasure("mw:panel:advance");
    beginPanelMeasure("mw:panel:step");
    endPanelMeasure("mw:panel:advance");
    endPanelMeasure("mw:panel:step");
    expect(performance.getEntriesByName("mw:panel:advance", "measure")).toHaveLength(0);
    expect(performance.getEntriesByName("mw:panel:step", "measure")).toHaveLength(1);
  });

  it("measures references independently of step and advance", () => {
    beginPanelMeasure("mw:reference:open");
    beginPanelMeasure("mw:panel:step");
    endPanelMeasure("mw:reference:open");
    endPanelMeasure("mw:panel:step");
    expect(performance.getEntriesByName("mw:reference:open", "measure")).toHaveLength(1);
    expect(performance.getEntriesByName("mw:panel:step", "measure")).toHaveLength(1);
  });
});
