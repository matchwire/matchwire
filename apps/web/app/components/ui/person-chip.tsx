import { useState } from "react";
import { cn } from "./cn";

/**
 * Show the full name without an honorific in staff data rows. The chip opens no detail
 * view, so wrap long names instead of truncating them (D-310). Table cells that must keep
 * one line can pass `whitespace-nowrap`. Use the presigned display image to protect the
 * original (ADR-0158). A missing or failed image falls back to the first character. Hide
 * both decorations from screen readers.
 */
export function PersonChip({
  name,
  avatarUrl,
  className,
}: {
  /** The person's full display name ("" = nameless — the empty circle). */
  name: string;
  /** Presigned display-raster URL; null = the initials chip. */
  avatarUrl: string | null;
  className?: string;
}) {
  return (
    <span data-testid="person-chip" className={cn("inline-flex items-center gap-1.5", className)}>
      <PersonChipAvatar name={name} avatarUrl={avatarUrl} />
      <span className="wrap-anywhere font-semibold" data-testid="person-chip-name">
        {name}
      </span>
    </span>
  );
}

/**
 * The chip's avatar circle alone, for rows that already lay out their own
 * name/detail block (the members table). Same fallback contract and testids
 * as inside {@link PersonChip}; `className` may resize it (default 20px).
 */
export function PersonChipAvatar({
  name,
  avatarUrl,
  className,
}: {
  name: string;
  avatarUrl: string | null;
  className?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const initial = [...name][0] ?? "";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-5 flex-none items-center justify-center overflow-hidden rounded-full bg-wire-tint font-bold text-legend text-wire-text",
        className,
      )}
    >
      {typeof avatarUrl === "string" && avatarUrl !== failedUrl ? (
        <img
          src={avatarUrl}
          alt=""
          className="h-full w-full object-cover"
          onError={() => setFailedUrl(avatarUrl)}
          data-testid="person-chip-image"
        />
      ) : (
        <span data-testid="person-chip-initial">{initial}</span>
      )}
    </span>
  );
}
