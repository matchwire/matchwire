import type { MessageOrigin, ThreadParticipantRole } from "@matchwire/schema";
import type { ReactNode } from "react";
import { cn } from "./ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";

/**
 * Shared thread-bubble rendering for both the employer thread and candidate
 * scout room. Human messages use a filled bubble
 * (own side wire-tint, counterpart card surface), agent = dashed border +
 * transparent ground + muted foreground, own side (human/agent alike)
 * right-aligned. The distinction rides the dashed border AND the actor
 * label, never color alone (design §4). Schema imports remain type-only so
 * this render path stays client-safe.
 */

/** The facets one bubble's visual derives from — a serialized message row's slice. */
export interface BubbleFacets {
  origin: MessageOrigin;
  /** The sender's side of the thread; null when not a participant / erased. */
  senderRole: ThreadParticipantRole | null;
}

/**
 * Bubble visual derived from sender role, origin, and viewer role.
 * `viewerRole` names the viewer's SIDE — a message from that side aligns
 * right (`self-end`); an unresolvable sender (`senderRole: null`) stays a
 * counterpart-side filled bubble.
 */
export function bubbleClasses(message: BubbleFacets, viewerRole: ThreadParticipantRole): string {
  const own = message.senderRole === viewerRole;
  return cn(
    "wrap-anywhere max-w-155 rounded-preview border px-3.5 py-2.5 text-meta",
    own ? "self-end" : "self-start",
    message.origin === "agent"
      ? cn("border-dashed bg-transparent text-fg-muted", own ? "border-wire" : "border-border-soft")
      : own
        ? "border-transparent bg-wire-tint"
        : "border-border-soft bg-surface",
  );
}

/** One thread bubble `<li>` with body and the accepted mock's quiet meta line. */
export function MessageBubble({
  message,
  viewerRole,
  senderLabel,
  meta,
}: {
  message: BubbleFacets & { id: string; body: string };
  viewerRole: ThreadParticipantRole;
  /** Actor label — each route derives it from its own viewpoint's label function. */
  senderLabel: string;
  /** The formatted meta fragment (each route's own catalog + date format). */
  meta: string;
}) {
  return (
    <li data-testid={`message-${message.id}`} className={bubbleClasses(message, viewerRole)}>
      <span>{message.body}</span>
      <span className="mt-1 block text-fg-muted text-legend">
        {senderLabel}
        {meta}
      </span>
    </li>
  );
}

/**
 * One folded agent run: a closed-by-default UNCONTROLLED Disclosure whose
 * identity is the run's first message id — callers key the element on
 * `runId` so a revalidation re-render never remounts the DOM node,
 * preserving the open state.
 */
export function AgentRunFold({
  runId,
  summary,
  children,
}: {
  /** The run's first message id — the stable key AND the testid suffix. */
  runId: string;
  /** The visible summary pill text (each route's own catalog). */
  summary: string;
  children: ReactNode;
}) {
  return (
    <li className="w-full self-center">
      <Disclosure data-testid={`agent-run-${runId}`}>
        <DisclosureTrigger className="mx-auto flex w-fit rounded-full border border-border border-dashed px-3.5 py-1 text-fg-faint text-sub">
          {summary}
        </DisclosureTrigger>
        <DisclosureContent asChild>
          <ol className="m-0 mt-2.5 flex list-none flex-col gap-2.5 p-0">{children}</ol>
        </DisclosureContent>
      </Disclosure>
    </li>
  );
}

/**
 * Centered fact row between message bubbles, without metadata or an actor label.
 * Callers derive these rows only from persisted records; absent facts render no row.
 */
export function SystemRow({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <li
      data-testid={testId}
      // self-center shrink-wraps the row, so the text sits centered without
      // a text-center handwrite (design:check §8 rule 7).
      className="wrap-anywhere self-center rounded-preview border border-border-soft border-dashed bg-transparent px-3.5 py-2.5 text-fg-faint text-sub"
    >
      {children}
    </li>
  );
}
