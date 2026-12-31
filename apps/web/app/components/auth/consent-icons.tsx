/**
 * Line glyphs for the MCP consent card. All inherit `currentColor`
 * and are decorative (`aria-hidden`) — the adjacent text carries the meaning.
 * Realm data: the ROUTE picks which glyph goes with which purpose/group row;
 * the card skeleton never chooses one itself.
 */

import type { ReactNode } from "react";

interface GlyphProps {
  className?: string;
}

function glyph(
  paths: ReactNode,
  { className, strokeWidth = 1.6 }: GlyphProps & { strokeWidth?: number },
) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ?? "size-3.5"}
    >
      {paths}
    </svg>
  );
}

/** Jobs and market data. */
export function ConsentSearchGlyph(props: GlyphProps) {
  return glyph(
    <>
      <circle cx="7" cy="7" r="4.4" />
      <path d="m13.8 13.8-3.5-3.5" />
    </>,
    props,
  );
}

/** Profile and job search preferences. */
export function ConsentPersonGlyph(props: GlyphProps) {
  return glyph(
    <>
      <circle cx="8" cy="5.2" r="2.7" />
      <path d="M2.8 13.6c.7-2.4 2.8-3.8 5.2-3.8s4.5 1.4 5.2 3.8" />
    </>,
    props,
  );
}

/** Applications and selection. */
export function ConsentPipelineGlyph(props: GlyphProps) {
  return glyph(
    <>
      <rect x="2.2" y="3" width="11.6" height="10.4" rx="1.6" />
      <path d="M5.4 3V1.8M10.6 3V1.8M5 8l2 2 4-3.4" />
    </>,
    props,
  );
}

/** Conversations with companies. */
export function ConsentChatGlyph(props: GlyphProps) {
  return glyph(
    <path d="M13.8 7.6c0 2.9-2.6 5.2-5.8 5.2-.7 0-1.4-.1-2-.3L2.5 13.5l.9-2.6a4.9 4.9 0 0 1-1.2-3.3c0-2.9 2.6-5.2 5.8-5.2s5.8 2.3 5.8 5.2Z" />,
    props,
  );
}

/** Materials. */
export function ConsentDocGlyph(props: GlyphProps) {
  return glyph(
    <>
      <path d="M9.4 1.8H4.2a1.3 1.3 0 0 0-1.3 1.3v9.8a1.3 1.3 0 0 0 1.3 1.3h7.6a1.3 1.3 0 0 0 1.3-1.3V5.5L9.4 1.8Z" />
      <path d="M9.2 1.8v3.9h3.9M5.5 8.6h5M5.5 11h5" />
    </>,
    props,
  );
}

/** Notifications. */
export function ConsentBellGlyph(props: GlyphProps) {
  return glyph(
    <path d="M12.4 6a4.4 4.4 0 0 0-8.8 0c0 3.2-1.3 4.6-1.3 4.6h11.4S12.4 9.2 12.4 6ZM6.7 13a1.5 1.5 0 0 0 2.6 0" />,
    props,
  );
}

/** Analytics and market data. */
export function ConsentAnalyticsGlyph(props: GlyphProps) {
  return glyph(<path d="M2.5 13.5h11M4.5 13V8.2M8 13V4.2M11.5 13V6.4" />, props);
}

export function ConsentPeopleGlyph(props: GlyphProps) {
  return glyph(
    <>
      <circle cx="6" cy="5.6" r="2.3" />
      <path d="M1.8 13c.6-2.1 2.3-3.3 4.2-3.3s3.6 1.2 4.2 3.3" />
      <circle cx="11.6" cy="6" r="1.9" />
      <path d="M11.2 9.8c1.7.1 2.8 1.2 3.2 3" />
    </>,
    props,
  );
}

/** Keep unmapped permissions visible in the fallback group. */
export function ConsentKeyGlyph(props: GlyphProps) {
  return glyph(
    <>
      <circle cx="5.4" cy="10.6" r="3.2" />
      <path d="m7.7 8.3 5.6-5.6M10.6 5.4l2 2M8.7 7.3l1.5 1.5" />
    </>,
    props,
  );
}

/** Actions the connected client cannot take. */
export function ConsentShieldGlyph(props: GlyphProps) {
  return glyph(
    <path d="M8 1.8 2.8 3.9v3.5c0 3.2 2.2 5.6 5.2 6.8 3-1.2 5.2-3.6 5.2-6.8V3.9L8 1.8Z" />,
    { strokeWidth: 1.5, ...props },
  );
}

/** The user can revoke access at any time. */
export function ConsentRevokeGlyph(props: GlyphProps) {
  return glyph(<path d="M13.6 8A5.6 5.6 0 1 1 8 2.4c1.8 0 3.4.8 4.5 2.1M12.8 1.8v2.9H9.9" />, {
    strokeWidth: 1.5,
    ...props,
  });
}

/** Identity of the provider. */
export function ConsentInfoGlyph(props: GlyphProps) {
  return glyph(
    <>
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 5v3.6M8 11.2v.1" />
    </>,
    { strokeWidth: 1.5, ...props },
  );
}

/** Where the user returns after consent. */
export function ConsentReturnGlyph(props: GlyphProps) {
  return glyph(
    <>
      <path d="M2.5 8h10M9 4.5 12.5 8 9 11.5" />
      <path d="M2.5 2.5v11" />
    </>,
    { strokeWidth: 1.5, ...props },
  );
}

/** Exchange arrows between the two ends of the connection. */
export function ConsentExchangeGlyph(props: GlyphProps) {
  return glyph(<path d="M2.5 5h10M10 2l3 3-3 3M13.5 11h-10M6 8l-3 3 3 3" />, {
    strokeWidth: 1.7,
    ...props,
  });
}
