import type { MatchFit } from "@matchwire/schema";
import type { ReactNode } from "react";
import { DD_CLASSES, DT_CLASSES, ENTRY_CLASSES, LIST_CLASSES } from "./candidate-room/room-classes";
import { Chip } from "./ui/chip";
import { cn } from "./ui/cn";

/** One value line of an axis row: the side's inline label + what it said. */
interface MatchListSide {
  label: string;
  value: string;
}

/** One row: item + verdict lead, each side's labelled value line, and an optional evidence line. */
export interface MatchListRow {
  /** Stable per-list row key — an axis name, a criterion id, a slot id. */
  key: string;
  item: string;
  verdict: string;
  tone: "within" | "outside" | "neutral";
  /**
   * The four-axis fit as the match card's chip: fit in the
   * green chip, near and out outlined — the verdict word rides inside the
   * chip. Absent = the plain verdict text (a row outside the four axes, or
   * an axis the posting leaves undisclosed keeps today's word).
   */
  chip?: Exclude<MatchFit, "none">;
  sides: readonly MatchListSide[];
  /**
   * The subordinate line after the sides: one plain sentence —
   * a criterion judgment's profile-sourced evidence. Absent = no line.
   */
  evidence?: string;
  /**
   * The head line's subordinate control seat after the verdict (a criteria row's source text
   * handle). Absent = no node — supply-less surfaces
   * keep byte-identical DOM.
   */
  action?: ReactNode;
}

/** Verdict tones: semantic-color text PLUS the word — never color alone. */
const MATCH_TONE_CLASSES = {
  within: "text-success-text",
  outside: "text-error-text",
  neutral: "text-fg-muted",
} as const;

/**
 * Comparison stack — the rail-fit face of a judgment-led comparison: each row
 * leads with item + verdict side by side (the verdict can never hide behind
 * a horizontal scroll), each side's value follows as its own labelled
 * line, and an optional evidence sentence closes the row. No `<table>`, no
 * `overflow-x` container — long values wrap in place. Display-only:
 * verdict words, tones, side labels and evidence arrive computed from the
 * callers' builders and the shared label modules.
 */
export function MatchList({ rows, testId }: { rows: readonly MatchListRow[]; testId: string }) {
  return (
    <dl className={LIST_CLASSES} data-testid={testId}>
      {rows.map((row) => (
        <div
          key={row.key}
          className={cn(ENTRY_CLASSES, "flex flex-wrap items-baseline gap-x-3 gap-y-1")}
          data-testid={`match-row-${row.key}`}
        >
          <dt className={cn(DT_CLASSES, "min-w-0 break-words text-fg text-meta")}>{row.item}</dt>
          {/* The verdict node precedes the value lines: the head line reads
              item + verdict in one glance. */}
          {row.chip !== undefined ? (
            <dd className="m-0">
              <Chip
                tier="quiet"
                className={
                  row.chip === "fit"
                    ? "border-transparent bg-success-tint text-success-text"
                    : undefined
                }
                data-testid={`match-verdict-${row.key}`}
                data-fit={row.chip}
              >
                {row.verdict}
              </Chip>
            </dd>
          ) : (
            <dd
              className={cn("m-0 text-meta", MATCH_TONE_CLASSES[row.tone])}
              data-testid={`match-verdict-${row.key}`}
            >
              {row.verdict}
            </dd>
          )}
          {row.action !== undefined ? <dd className="m-0">{row.action}</dd> : null}
          {row.sides.map((side) => (
            <dd key={side.label} className={cn(DD_CLASSES, "flex w-full gap-x-2")}>
              <span className={cn(DT_CLASSES, "shrink-0")}>{side.label}</span>
              <span className="min-w-0 break-words">{side.value}</span>
            </dd>
          ))}
          {row.evidence !== undefined ? (
            <dd
              className={cn(DD_CLASSES, "w-full text-fg-muted text-sub")}
              data-testid={`match-evidence-${row.key}`}
            >
              {row.evidence}
            </dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}
