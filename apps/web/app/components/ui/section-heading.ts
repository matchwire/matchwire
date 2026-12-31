/**
 * The section-heading step both realms share (docs/design/decisions.md D-111:
 * 16.5px / bold with a 10px gap below). Not for an h2 placed directly under a
 * `space-y-*` parent — ADR-0238 bans zero-margin utilities there, so such a
 * heading writes `mb-2.5 font-bold text-fg text-title` instead.
 */
export const SECTION_HEADING_CLASSES = "m-0 mb-2.5 font-bold text-fg text-title";
