import { orgSettingsNavSeat } from "@matchwire/edition";
import type { OrgMemberRole } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { NavLink } from "react-router";
import { editionWebNavItems } from "../edition-web-nav-table";
import { pageRailHeight } from "../lib/page-rail-height";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { ErrorFace } from "./shell/route-error";
import { cn, FOCUS_RING } from "./ui/cn";

/**
 * Client-safe org settings display helpers. Type-only imports from `@matchwire/schema` are erased at compile
 * time; keeping the VALUES here — not in a `*.server.ts` module — prevents render-side server imports from
 * silently breaking client navigation.
 *
 * Catalog-backed builders (docs/i18n.md conversion recipe ②) and token-only styling.
 */

/** Role labels — compile-time exhaustive over the locked vocabulary. */
export function orgRoleLabels(t: TFunction): Record<OrgMemberRole, string> {
  return {
    admin: t("org:role.admin"),
    member: t("org:role.member"),
    evaluator: t("org:role.evaluator"),
  } satisfies Record<OrgMemberRole, string>;
}

/** Why the viewer may not operate the org settings surfaces (mirror of the server type). */
export type OrgForbiddenReason = "not_admin" | "no_admin";

const NAV_LINK_CLASSES = cn(
  "coarse-hit-target inline-flex items-center rounded-slot text-meta no-underline",
  FOCUS_RING,
);

/** Rail visibility inputs, mirrored from the staff shell's viewer flags. */
export interface OrgNavViewer {
  isAdmin: boolean;
  /**
   * The routes of the items an EE module added to this rail that the viewer
   * is shown, decided by the shell's loader; the rail renders those items
   * after the core tabs, in the module's order.
   */
  editionNavItems: readonly string[];
}

/**
 * The left rail is the org settings' ONE navigation: it lists exactly the
 * tabs the viewer can open — admins every core tab, other full staff none
 * of them — and, after the core tabs, the items an EE module added at this
 * seat that the shell's loader let this viewer see (the usage tab and the
 * billing tab are two, in a build with the EE web bundle). Hiding a link is
 * not authorization; each route keeps its server-side gate (ADR-0091).
 */
export function OrgNav({ viewer }: { viewer: OrgNavViewer }) {
  const { t } = useTranslation("org");
  const items = [
    ...(viewer.isAdmin
      ? [
          { to: "/org/profile", end: true, testId: "org-nav-profile", label: t("nav.profile") },
          { to: "/org/members", end: false, testId: "org-nav-members", label: t("nav.members") },
          { to: "/org/auth", end: false, testId: "org-nav-auth", label: t("nav.auth") },
        ]
      : []),
    // The module's items carry their label as `<namespace>:<key>` of the
    // module's own catalogs, which the same translator resolves.
    ...editionWebNavItems
      .filter(
        (item) =>
          item.seat === orgSettingsNavSeat.id && viewer.editionNavItems.includes(item.route),
      )
      .map((item) => ({ to: item.to, end: false, testId: item.testId, label: t(item.label) })),
  ];
  return (
    <nav
      ref={pageRailHeight}
      className="flex flex-wrap items-center gap-1 min-[901px]:page-rail min-[901px]:flex-col min-[901px]:items-stretch"
      data-testid="org-nav"
    >
      {items.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          data-testid={item.testId}
          className={({ isActive }) =>
            cn(
              NAV_LINK_CLASSES,
              "px-3.5 py-2",
              isActive
                ? "bg-wire-tint font-semibold text-wire-text"
                : "text-fg-muted hover:bg-ink-tint",
            )
          }
        >
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}

/**
 * The first tab the viewer's rail opens — the menu's organization-settings
 * door: the profile tab for an admin, else the first item an EE module added
 * at the rail's seat that the shell's loader shows them, else no door.
 */
export function orgSettingsDoorOf(viewer: OrgNavViewer): string | undefined {
  if (viewer.isAdmin) return "/org/profile";
  return editionWebNavItems.find(
    (item) => item.seat === orgSettingsNavSeat.id && viewer.editionNavItems.includes(item.route),
  )?.to;
}

/** Which org settings tab refused the viewer — its sentence names what it guards. */
export type OrgForbiddenSurface = "profile" | "members" | "auth";

/**
 * The org settings tabs' 403, drawn as the one error face: what the tab
 * guards, who to ask, and the way home (the staff home opens for every
 * role, the evaluator's included). When the organization has no admin at
 * all there is nobody to ask, so the face prints the operator's bootstrap
 * command instead — with the real organization id, paste-ready (the id's
 * only display seat).
 */
export function OrgForbidden({
  reason,
  surface,
  organizationId,
}: {
  reason: OrgForbiddenReason;
  surface: OrgForbiddenSurface;
  organizationId: string;
}) {
  const { t } = useTranslation(["org", "common"]);
  // Literal keys so the i18n extractor can discover them.
  const surfaceSentence: Record<OrgForbiddenSurface, string> = {
    profile: t("forbidden.surface.profile"),
    members: t("forbidden.surface.members"),
    auth: t("forbidden.surface.auth"),
  };
  const noAdmin = reason === "no_admin";
  return (
    <ErrorFace
      testId="org-forbidden"
      heading={t("common:forbidden.title")}
      message={noAdmin ? t("forbidden.noAdminLead") : surfaceSentence[surface]}
      {...(!noAdmin && {
        ask: t("common:forbidden.askAdmin"),
        askTestId: "org-forbidden-ask-admin",
      })}
      links={[{ to: STAFF_HOME_HREF, label: t("common:error.backHome") }]}
    >
      {noAdmin ? (
        <pre
          className="m-0 overflow-x-auto whitespace-pre-wrap break-all rounded-input bg-ink-tint px-3 py-2 text-left text-fg text-meta"
          data-testid="org-forbidden-bootstrap"
        >
          {/*
           * Keep the command literal in code because angle brackets
           * conflict with ICU tags. Only localized prose comes from the catalog.
           */}
          <code>
            {`pnpm --filter @matchwire/db grant-member -- --organization ${organizationId} --email <${t("forbidden.bootstrapEmailPlaceholder")}>`}
          </code>
        </pre>
      ) : null}
    </ErrorFace>
  );
}
