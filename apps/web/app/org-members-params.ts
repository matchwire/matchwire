import { type OrgMemberRole, orgMemberRoleSchema } from "@matchwire/schema";

/**
 * URL-parameter layer for /org/members. Pure functions only — the
 * `search-params.ts` grammar scaled down to this page's four names:
 * `tab` (`members` default / `invites`), `q` and `role` (both tabs'
 * vocabulary — the search and the role filter apply to the SELECTED tab's
 * list: name/email on members, email on invites), and `page` (the selected
 * tab's 1-based page; absent = page 1, and a value that is no page number
 * reads as page 1). Changing `q`/`role` or switching tabs DROPS `page`; a
 * malformed `role` is a caller bug, so the loader answers 400.
 */

/** Client-safe page size for both members-tab tables. */
export const ORG_MEMBERS_PAGE_SIZE = 20;

/**
 * Client-safe copy of the bulk-invite bound. The COMPONENT must not read
 * `@matchwire/db`'s `STAFF_INVITATION_BULK_MAX` — that import drags the db
 * package (node:crypto included) into the client bundle and kills
 * hydration (measured on this page); a server-side test pins the two
 * values equal.
 */
export const ORG_INVITE_BULK_MAX = 50;

export interface ParsedMembersSearch {
  tab: "members" | "invites";
  /** Trimmed search term; `""` = no search. */
  q: string;
  /** Role filter; `undefined` = every role. */
  role: OrgMemberRole | undefined;
  /** The raw `?page=` value (`null` = absent); the loader rounds it. */
  page: string | null;
}

/** Parse the page's params; `null` = malformed request (400). */
export function parseMembersSearch(params: URLSearchParams): ParsedMembersSearch | null {
  const rawRole = params.get("role");
  let role: OrgMemberRole | undefined;
  if (rawRole !== null && rawRole !== "") {
    const parsed = orgMemberRoleSchema.safeParse(rawRole);
    if (!parsed.success) return null;
    role = parsed.data;
  }
  return {
    tab: params.get("tab") === "invites" ? "invites" : "members",
    q: (params.get("q") ?? "").trim(),
    role,
    page: params.get("page"),
  };
}

/**
 * Switch tabs: each tab is its own list, so the search, the role filter,
 * and the page all reset. `members` is the default lens,
 * represented canonically by the parameter's absence.
 */
export function membersParamsWithTab(tab: "members" | "invites"): URLSearchParams {
  const next = new URLSearchParams();
  if (tab !== "members") next.set("tab", tab);
  return next;
}

/**
 * Turn to `page` inside the current list: `tab`, `q` and `role` stay, and
 * page 1 is represented canonically by the parameter's absence.
 */
export function membersParamsWithPage(current: URLSearchParams, page: number): URLSearchParams {
  const next = new URLSearchParams();
  for (const name of ["tab", "q", "role"]) {
    const value = current.get(name);
    if (value !== null && value !== "") next.set(name, value);
  }
  if (page > 1) next.set("page", String(page));
  return next;
}
