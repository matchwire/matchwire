import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { coreRoutes } from "../routes";
import { ROLE_ROUTES } from "./route-code-ahead";

/**
 * A role's code is read ahead by its layout and by the names of the role's
 * pages outside the layout (docs/decisions/0261). A page added at the root of
 * the route table belongs to neither list until someone sorts it: this walk
 * turns red on it, so a page a role sends to cannot fall out of the read
 * unnoticed — and with it, a send made with the line down back onto the
 * browser's own error page.
 *
 * The walk reads the core table. A page an edition module joins under a
 * role's layout is in that role by the manifest; one it joins at the root,
 * with no shell, is outside both roles.
 */

/** Pages at the root of the table that belong to neither role. */
const OUTSIDE_BOTH_ROLES = [
  "routes/analytics",
  "routes/legal-notice",
  "routes/not-found",
  "routes/oauth-consent",
  "routes/org-invite",
  "routes/org-legal-notice",
  "routes/org-oauth-consent",
  "routes/org-onboarding",
  "routes/org-settings-connections-google-calendar-callback",
  "routes/org-signin",
  "routes/org-signup",
  "routes/org-signup-verify",
  "routes/public-job",
  "routes/public-jobs",
  "routes/reset-password",
  "routes/security-setup",
  "routes/settings-connections-google-calendar-callback",
  "routes/signin",
  "routes/styleguide",
  "routes/welcome",
];

const idOf = (entry: { id?: string; file: string }) =>
  entry.id ?? entry.file.replace(/\.tsx?$/, "");

/** A route module with a default export is a page: the build's `hasDefaultExport`. */
function hasPage(file: string): boolean {
  const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
  return /^export default\b/m.test(source);
}

describe("the pages at the root of the route table", () => {
  const layouts = [ROLE_ROUTES.staff.layout, ROLE_ROUTES.candidate.layout];
  const rootPages = coreRoutes
    .filter((entry) => !layouts.includes(idOf(entry)) && hasPage(entry.file))
    .map(idOf)
    .sort();

  it("are each sorted into one role or outside both, by name", () => {
    const sorted = [
      ...ROLE_ROUTES.staff.outsideLayout,
      ...ROLE_ROUTES.candidate.outsideLayout,
      ...OUTSIDE_BOTH_ROLES,
    ];
    expect(new Set(sorted).size).toBe(sorted.length);
    expect(rootPages).toEqual([...sorted].sort());
  });

  it("sit beside the two role layouts the read-ahead names", () => {
    const withChildren = coreRoutes.filter((entry) => (entry.children ?? []).length > 0);
    expect(
      withChildren
        .map(idOf)
        .filter((id) => layouts.includes(id))
        .sort(),
    ).toEqual([...layouts].sort());
  });

  it("see a page where the module has a default export and none where it has not", () => {
    expect(hasPage("routes/org-profile.tsx")).toBe(true);
    expect(hasPage("routes/api-companies.tsx")).toBe(false);
  });
});
