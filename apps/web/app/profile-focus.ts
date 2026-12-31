import { COMPLETENESS_SECTION_IDS, type CompletenessSectionId } from "@matchwire/schema";

/**
 * The `/profile?focus=` deep-link contract: `focus=<sectionId>` scrolls to
 * the section. Parsing is pure and closed over the completeness vocabulary —
 * garbage params are a no-op, never an error. The params are consumed on
 * first render (the route strips them with a replace navigation), so
 * re-renders and back-navigation do not re-fire.
 */

export type ProfileFocus = { kind: "section"; sectionId: CompletenessSectionId };

export function parseProfileFocus(searchParams: URLSearchParams): ProfileFocus | null {
  const focus = searchParams.get("focus");
  if (focus === null) return null;
  if ((COMPLETENESS_SECTION_IDS as readonly string[]).includes(focus)) {
    return { kind: "section", sectionId: focus as CompletenessSectionId };
  }
  return null;
}

/**
 * The DOM anchor a focus scrolls to. The one meter row without its own section element maps onto the
 * section that edits it (proficiency → skills); every other id — certificates included — is its own
 * anchor. The /conditions-owned rows (desiredSalary, mobility, desiredLocations) never reach here through
 * the suggestion navigation path: `suggestionHref` sends them to /conditions — and a hand-typed one simply
 * finds no anchor (no-op).
 */
export function focusAnchorId(focus: ProfileFocus): string {
  switch (focus.sectionId) {
    case "proficiency":
      return "section-skills";
    default:
      return `section-${focus.sectionId}`;
  }
}
