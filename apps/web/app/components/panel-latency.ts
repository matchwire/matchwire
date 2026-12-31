import { useEffect, useRef, useState } from "react";

/**
 * The switching latency budget shared by the panel walk, the decide
 * auto-advance, and the reference open. Progress UI is a confession that the
 * budget was missed: while a read is pending, nothing is shown until this
 * many milliseconds elapsed — only then the Spinner appears. The nav scrim's
 * 150ms delay is navigation-only and unrelated.
 */
export const PANEL_LATENCY_BUDGET_MS = 200;

export type PendingGracePhase = "hidden" | "visible";

export interface PendingGraceMachine {
  /** Pending shows nothing until the budget elapses; content arrival hides. */
  setPending: (pending: boolean) => void;
  /** A target change discards the running clock and any visible progress. */
  reset: () => void;
  dispose: () => void;
}

/**
 * Framework-free timing machine (fake-timer testable): sustained pending
 * reveals progress only after `budgetMs`; pending that ends earlier never
 * becomes visible.
 */
export function createPendingGraceMachine(
  budgetMs: number,
  onPhase: (phase: PendingGracePhase) => void,
): PendingGraceMachine {
  let phase: PendingGracePhase = "hidden";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const transition = (next: PendingGracePhase): void => {
    if (next === phase) return;
    phase = next;
    onPhase(next);
  };

  return {
    setPending(pending) {
      if (pending) {
        if (phase === "hidden" && timer === undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            transition("visible");
          }, budgetMs);
        }
      } else {
        clearTimer();
        transition("hidden");
      }
    },
    reset() {
      clearTimer();
      transition("hidden");
    },
    dispose() {
      clearTimer();
    },
  };
}

/**
 * The machine on React state: `true` once `pending` has lasted the budget
 * for the SAME target. A `targetKey` change restarts the clock, so a walk
 * from one cold target to another gets a fresh budget.
 */
export function usePendingGrace(pending: boolean, targetKey: string | null): boolean {
  const [overdue, setOverdue] = useState(false);
  // The stable state setter lets each component instance retain one machine.
  const [machine] = useState(() =>
    createPendingGraceMachine(PANEL_LATENCY_BUDGET_MS, (phase) => {
      setOverdue(phase === "visible");
    }),
  );
  const keyRef = useRef(targetKey);
  useEffect(() => {
    if (keyRef.current !== targetKey) {
      keyRef.current = targetKey;
      machine.reset();
    }
    machine.setPending(pending);
  }, [machine, pending, targetKey]);
  useEffect(() => () => machine.dispose(), [machine]);
  return overdue;
}

export type PanelMeasureName = "mw:panel:step" | "mw:panel:advance" | "mw:reference:open";

/** step and advance are exclusive transitions of the same panel; a new one supersedes an unfinished sibling. */
const PANEL_TRANSITION_MEASURES: readonly PanelMeasureName[] = [
  "mw:panel:step",
  "mw:panel:advance",
];

function performanceAvailable(): boolean {
  return (
    typeof performance !== "undefined" &&
    typeof performance.mark === "function" &&
    typeof performance.measure === "function" &&
    typeof performance.clearMarks === "function" &&
    typeof performance.getEntriesByName === "function"
  );
}

/** Start one switching measure. Target identity never rides the mark (name and detail stay plain). */
export function beginPanelMeasure(name: PanelMeasureName): void {
  if (!performanceAvailable()) return;
  const superseded = name === "mw:reference:open" ? [name] : PANEL_TRANSITION_MEASURES;
  for (const measure of superseded) {
    performance.clearMarks(`${measure}:start`);
  }
  performance.mark(`${name}:start`);
}

/** Record the measure if its start mark stands; otherwise a harmless no-op. */
export function endPanelMeasure(name: PanelMeasureName): void {
  if (!performanceAvailable()) return;
  const startMark = `${name}:start`;
  if (performance.getEntriesByName(startMark, "mark").length === 0) return;
  performance.measure(name, startMark);
  performance.clearMarks(startMark);
}

/**
 * Drop unfinished transition marks. A mark left by a closed or unmounted
 * panel must never close against a later, unrelated commit.
 */
export function discardPanelMeasures(): void {
  if (!performanceAvailable()) return;
  for (const measure of PANEL_TRANSITION_MEASURES) {
    performance.clearMarks(`${measure}:start`);
  }
}
