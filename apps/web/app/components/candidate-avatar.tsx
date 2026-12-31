import { useState } from "react";

/**
 * The employer-facing candidate identity chip (ADR-0158): a display-only
 * circle riding the identity block wherever the candidate's real name
 * renders. `url` is a presigned display-raster URL — the loader hands out
 * ONLY worker-generated rasters — and null (no avatar, render pending,
 * storage off) or a failed load falls back to the name's first character;
 * a nameless view shows the empty circle. Decoration only: `aria-hidden`,
 * empty alt — the adjacent name text stays the accessible identity and the
 * testId contract.
 */
export function CandidateAvatar({
  url,
  name,
}: {
  /** Presigned display-raster URL from the loader; null = the initials chip. */
  url: string | null;
  /** The view's display name ("" = nameless — the empty circle). */
  name: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const initial = [...name][0] ?? "";
  return (
    <span
      aria-hidden="true"
      data-testid="candidate-avatar"
      className="inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border-soft bg-surface-2"
    >
      {typeof url === "string" && url !== failedUrl ? (
        <img
          src={url}
          alt=""
          className="h-full w-full object-cover"
          onError={() => setFailedUrl(url)}
          data-testid="candidate-avatar-image"
        />
      ) : (
        <span className="font-bold text-fg-muted text-sub" data-testid="candidate-avatar-initial">
          {initial}
        </span>
      )}
    </span>
  );
}
