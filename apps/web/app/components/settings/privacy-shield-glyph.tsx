/**
 * The privacy page's shared empty-state glyph: a small shield drawn with the
 * wire/ink tokens only (no new hue). Decoration for the `EmptyState` `visual`
 * slot — the slot renders aria-hidden, so the copy stays the sole carrier of
 * meaning.
 */
export function PrivacyShieldGlyph() {
  return (
    <span className="grid size-12 place-items-center rounded-full bg-ink-tint">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="size-6 text-wire"
      >
        <path d="M12 3l7 3v5c0 4.4-2.8 8-7 10-4.2-2-7-5.6-7-10V6l7-3z" />
        <path d="M9 12l2 2 4-4" />
      </svg>
    </span>
  );
}
