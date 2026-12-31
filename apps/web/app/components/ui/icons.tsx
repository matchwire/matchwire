import { cn } from "./cn";

/**
 * Inline SVG icons for the primitives: a handful of stroke
 * glyphs, `currentColor`, no icon library (ADR-0097). Decorative by default
 * (`aria-hidden`): the accessible name lives on the wrapping control
 * (the `common:ui.*` catalog), never on the glyph.
 */
type IconProps = { className?: string };

function iconClass(className?: string): string {
  return cn("inline-block size-4 shrink-0 align-middle", className);
}

export function ChevronDownIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

export function CloseIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

/** ⤢ — the panel header's Expand: the same subject on its standalone page. */
export function ExpandIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M9 3h4v4M13 3L8.5 7.5M7 13H3V9M3 13l4.5-4.5" />
    </svg>
  );
}

export function SearchIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  );
}

export function MenuIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
    </svg>
  );
}

export function AlertIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 4.75v3.75" />
      <path d="M8 11.25h.01" />
    </svg>
  );
}

/** Sun — the light theme's choice. */
export function SunIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M12.6 3.4l-1.06 1.06M4.46 11.54L3.4 12.6" />
    </svg>
  );
}

/** Crescent moon — the dark theme's choice. */
export function MoonIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M13.5 9.6A5.75 5.75 0 0 1 6.4 2.5a5.75 5.75 0 1 0 7.1 7.1z" />
    </svg>
  );
}

/** Circle with one half filled — the theme that follows the device. */
export function HalfCircleIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 1.5a6.5 6.5 0 0 0 0 13z" fill="currentColor" />
    </svg>
  );
}

/** Document sheet with a folded corner — the materials shelf's file-kind fallback. */
export function FileIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M4 1.75h5.5L12 4.25v10H4z" />
      <path d="M9.5 1.75v2.5H12" />
    </svg>
  );
}

/**
 * Document sheet holding JSON braces — the materials shelf's JSON Resume
 * face. The braces are cubic-bezier paths (glyph text overflows the sheet)
 * and take the surrounding text color, so a wire-toned wrapper accents them.
 */
export function JsonResumeIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M4 1.75h5.5L12 4.25v10H4z" />
      <path d="M9.5 1.75v2.5H12" />
      <g className="text-wire-text" strokeWidth="1.1">
        <path d="M7.1 6.9c-0.55 0-0.8 0.25-0.8 0.8v0.6c0 0.45-0.2 0.6-0.6 0.6 0.4 0 0.6 0.15 0.6 0.6v0.6c0 0.55 0.25 0.8 0.8 0.8" />
        <path d="M8.9 6.9c0.55 0 0.8 0.25 0.8 0.8v0.6c0 0.45 0.2 0.6 0.6 0.6-0.4 0-0.6 0.15-0.6 0.6v0.6c0 0.55-0.25 0.8-0.8 0.8" />
      </g>
    </svg>
  );
}

/** Globe — the materials shelf's URL-kind fallback. */
export function GlobeIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx="8" cy="8" r="6.25" />
      <path d="M1.75 8h12.5" />
      <path d="M8 1.75c1.8 1.65 2.7 3.73 2.7 6.25S9.8 12.6 8 14.25C6.2 12.6 5.3 10.52 5.3 8S6.2 3.4 8 1.75z" />
    </svg>
  );
}

/**
 * In-flight glyph for row/button progress: the ✦ mark spinning, halted for
 * reduced-motion users (§12). Pair it with `aria-busy` on the busy container
 * — the glyph itself stays decorative.
 */
export function Spinner({ className }: IconProps) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block animate-spin select-none motion-reduce:animate-none", className)}
    >
      ✦
    </span>
  );
}

export function CheckIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M3 8.5l3.5 3.5L13 5" />
    </svg>
  );
}

/** Shield with a check — the privacy document's glyph on the legal consent face. */
export function ShieldCheckIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M8 1.8 3 3.7v3.6c0 3.1 2.1 5.6 5 6.9 2.9-1.3 5-3.8 5-6.9V3.7L8 1.8Z" />
      <path d="m5.6 8 1.7 1.7L10.6 6.3" />
    </svg>
  );
}

/** Arrow leaving a box — a door that opens the operator's own site in a new tab. */
export function ExternalLinkIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M4 2h6v6M10 2 3 9" />
    </svg>
  );
}
