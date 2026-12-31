import type { CandidacyState } from "@matchwire/schema";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { candidacyStateLabel } from "../candidacy-labels";
import { cn } from "./cn";

/**
 * Four state-display tones: neutral progress, active emphasis, recorded
 * decision, and weak closed state. New state machines must map into these
 * tones before adding a chip.
 */
export type StateChipTone = "progress" | "active" | "record" | "closed";

/** Sole CandidacyState-to-tone map; candidacy labels remain canonical elsewhere. */
const CANDIDACY_TONES: Record<CandidacyState, StateChipTone> = {
  applied: "progress",
  screening_passed: "progress",
  interviewing: "progress",
  offered: "active",
  // Accepted records the hire decision and is the sole amber state.
  accepted: "record",
  converted: "active",
  withdrawn: "closed",
  declined: "closed",
};

/**
 * The §9-① record face — this file is design:check-allowlisted for amber;
 * exported so tests assert amber presence/absence without writing the
 * tokens themselves.
 */
export const RECORD_TONE_CLASSES = ["border-amber", "bg-amber-tint"] as const;
export const RECORD_MARKER_CLASS = "bg-amber";

const TONE_CLASSES: Record<StateChipTone, string> = {
  progress: "border-transparent bg-ink-tint text-fg",
  active: "border-transparent bg-wire-tint text-wire-text",
  record: cn(RECORD_TONE_CLASSES.join(" "), "text-fg"),
  closed: "border-border-soft text-fg-muted",
};

type Marker = "outline" | "filled" | "none";

const TONE_MARKERS: Record<StateChipTone, Marker> = {
  progress: "outline",
  active: "filled",
  record: "filled",
  closed: "none",
};

export type StateChipProps =
  | { state: CandidacyState; className?: string; "data-testid"?: string }
  | {
      tone: StateChipTone;
      marker?: boolean;
      className?: string;
      children: ReactNode;
      "data-testid"?: string;
    };

/**
 * State display distinguished by text and marker, with color only as
 * reinforcement. Candidacy uses the built-in map; other state machines assign
 * one of the four tones. Candidacy labels come from the localized label module.
 */
export function StateChip(props: StateChipProps) {
  const { t } = useTranslation("pipeline");
  const isCandidacyArm = "state" in props;
  const tone = isCandidacyArm ? CANDIDACY_TONES[props.state] : props.tone;
  const label: ReactNode = isCandidacyArm ? candidacyStateLabel(t, props.state) : props.children;
  const marker: Marker = isCandidacyArm || (props.marker ?? true) ? TONE_MARKERS[tone] : "none";
  return (
    <span
      data-testid={props["data-testid"]}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-meta",
        TONE_CLASSES[tone],
        props.className,
      )}
    >
      {marker !== "none" ? (
        <span
          aria-hidden="true"
          className={cn(
            "size-2 shrink-0 rounded-full",
            marker === "outline" ? "border border-current" : null,
            marker === "filled" ? (tone === "record" ? RECORD_MARKER_CLASS : "bg-wire") : null,
          )}
        />
      ) : null}
      {label}
    </span>
  );
}
