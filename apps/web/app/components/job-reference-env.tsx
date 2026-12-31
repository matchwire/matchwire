import { createContext, type ReactNode, useContext } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { cn, FOCUS_RING } from "./ui/cn";

/**
 * How a decision surface opens the job reference. A host that
 * owns a reference panel — and knows which job the judgment is about —
 * supplies `{jobId, open}` through this provider; consumers (the match
 * card's trigger, later the criteria rows' handles) render their controls
 * only under a supply. No provider (home cards, the standalone decision
 * page, job-less pool rooms) means no nodes at all — the comparison band's silent
 * degrade posture, so supply-less surfaces keep byte-identical
 * DOM.
 */
/** A jump destination: the brief section a criterion's kind lands on. */
export interface JobReferenceTarget {
  kind: "meet" | "decline";
}

export interface JobReferenceEnv {
  /** The supplied job — the reference panel's subject. */
  jobId: string;
  /** Open the reference panel (already open = stays open), optionally landing on a section. */
  open: (target?: JobReferenceTarget) => void;
  /** The reference read already answered — an open renders synchronously. */
  warm: boolean;
}

const JobReferenceContext = createContext<JobReferenceEnv | null>(null);

/**
 * The job-agnostic opener: a surface listing decisions about
 * MANY jobs supplies `(jobId) => void` so a card's job ref-chip can open
 * the reference for ITS job. `JobReferenceHost` supplies it for its one
 * job. No supply = the chip is inert text.
 */
const JobReferenceOpenerContext = createContext<((jobId: string) => void) | null>(null);

export function JobReferenceOpenerProvider({
  value,
  children,
}: {
  value: ((jobId: string) => void) | null;
  children: ReactNode;
}) {
  return (
    <JobReferenceOpenerContext.Provider value={value}>
      {children}
    </JobReferenceOpenerContext.Provider>
  );
}

/** The surface's job-agnostic opener, or null (chips render as text). */
export function useJobReferenceOpener(): ((jobId: string) => void) | null {
  return useContext(JobReferenceOpenerContext);
}

export function JobReferenceProvider({
  value,
  children,
}: {
  value: JobReferenceEnv | null;
  children: ReactNode;
}) {
  return <JobReferenceContext.Provider value={value}>{children}</JobReferenceContext.Provider>;
}

/** The surface's reference supply, or null (consumers render nothing). */
export function useJobReference(): JobReferenceEnv | null {
  return useContext(JobReferenceContext);
}

/** Show the job alongside the current view — the reference panel's trigger; absent without a supply. */
export function JobReferenceTrigger({ className }: { className?: string }) {
  const env = useJobReference();
  const { t } = useTranslation("jobs");
  if (env === null) return null;
  return (
    <Button
      type="button"
      size="xs"
      className={className}
      onClick={() => env.open()}
      data-testid="job-reference-open"
      data-reference-warm={env.warm}
    >
      {t("reference.open")}
    </Button>
  );
}

/**
 * source text — a criteria row's link-look jump handle: opens the
 * reference and lands on the criterion kind's brief section. Section-grained
 * by design — a derived criterion carries no span into the brief text, so a
 * verbatim highlight would be false precision.
 */
export function JobReferenceSourceHandle({
  kind,
  criterionId,
}: {
  kind: JobReferenceTarget["kind"];
  criterionId: string;
}) {
  const env = useJobReference();
  const { t } = useTranslation("jobs");
  if (env === null) return null;
  return (
    <button
      type="button"
      className={cn(
        "coarse-hit-target cursor-pointer rounded-input border-0 bg-transparent p-0 text-meta text-wire-text hover:underline",
        FOCUS_RING,
      )}
      onClick={() => env.open({ kind })}
      data-testid={`job-reference-source-${criterionId}`}
    >
      {t("reference.source")}
    </button>
  );
}
