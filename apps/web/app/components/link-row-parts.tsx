import type { ParsedLink } from "@matchwire/schema";
import { cn, FOCUS_RING } from "./ui/cn";

/**
 * The look of one link row shared by both realms (D-161, the sibling of
 * `entry-list-parts.tsx`): a favicon or monogram, the display name derived
 * from the URL, and the host. The module owns appearance only — no hook, no
 * copy, no knowledge of how a row is removed — so the candidate profile's
 * optimistic remove and the company page's fetcher form wear the same face.
 * Favicons load only through the same-origin `/api/favicon` proxy; clients
 * never fetch an external icon directly.
 */

/** One link row: the body on the left, the row's verb pushed to the right edge. */
export const LINK_ROW_CLASSES = "flex flex-wrap items-center gap-2.5";

/** A host, a user name and a pasted string are typed values: each folds inside itself. */
export const LINK_MAIN_CLASSES = "wrap-anywhere font-semibold text-body text-fg";
export const LINK_HOST_CLASSES = "wrap-anywhere text-fg-faint text-sub";

/** Local text monogram for a known network, requiring no external asset. */
export function MonoBadge({ monogram }: { monogram: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-4.5 shrink-0 items-center justify-center rounded-input bg-ink-tint font-bold text-fg-muted text-legend leading-none"
    >
      {monogram}
    </span>
  );
}

/** Decorative 16px favicon loaded only through the same-origin proxy. */
export function FaviconImage({ host }: { host: string }) {
  return (
    <img
      src={`/api/favicon?domain=${encodeURIComponent(host)}`}
      alt=""
      aria-hidden="true"
      loading="lazy"
      className="size-4 shrink-0 rounded-input"
    />
  );
}

/** A row renders as a known network, generic URL, or plain-text fallback. */
export function LinkRowBody({
  info,
  rawUrl,
}: {
  info: ParsedLink | null;
  rawUrl: string | undefined;
}) {
  if (info === null) return <span className={LINK_MAIN_CLASSES}>{rawUrl}</span>;
  const body =
    info.kind === "network" ? (
      <>
        <MonoBadge monogram={info.monogram} />
        <span className={LINK_MAIN_CLASSES}>{info.displayName}</span>
        <span className={LINK_HOST_CLASSES}>
          {info.username === undefined ? info.host : `@${info.username}`}
        </span>
      </>
    ) : (
      <>
        <FaviconImage host={info.host} />
        <span className={LINK_MAIN_CLASSES}>{info.host}</span>
      </>
    );
  return (
    <a
      href={info.url}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "inline-link coarse-hit-target flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-input",
        FOCUS_RING,
      )}
    >
      {body}
    </a>
  );
}
