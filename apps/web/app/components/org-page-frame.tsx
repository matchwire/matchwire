import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useRouteLoaderData } from "react-router";
import type { StaffShellData } from "../shell.server";
import { OrgNav } from "./org-labels";
import { cn } from "./ui/cn";
import { PageHeader } from "./ui/page-header";

/**
 * Organization settings sit on the one page canvas every shell page shares:
 * a 220px persistent table of contents plus one fluid panel inside it. The
 * outer frame supplies the canonical 24px page padding used by every product page.
 *
 * Every tab shares ONE page heading — Organization settings, the h1 alone, with no
 * explanatory line under it: the user menu's Settings entry is the standing door
 * to personal settings, so the page does not point at it (D-163) — and
 * carries its own tab name as the panel heading. The rail reads the shell's
 * viewer flags so it lists exactly the tabs this viewer can open (visibility
 * is not access control; the routes keep their server gates — ADR-0091).
 */
export function OrgPageFrame({
  tab,
  bodyClassName,
  children,
}: {
  /** The tab's own panel heading (the mock's h2). */
  tab: ReactNode;
  bodyClassName?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("org");
  const shellData = useRouteLoaderData<{ shell: StaffShellData }>("layouts/staff-shell");
  const viewer = {
    isAdmin: shellData?.shell.isAdmin === true,
    editionNavItems: shellData?.shell.editionNavItems ?? [],
  };
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell">
        <PageHeader className="mb-3" title={t("frame.title")} />
        <div
          className="grid grid-cols-1 items-start gap-6 min-[901px]:grid-cols-(--org-cols)"
          style={{ "--org-cols": "220px minmax(0,1fr)" } as CSSProperties}
        >
          <OrgNav viewer={viewer} />
          <div className={cn("min-w-0", bodyClassName ?? "space-y-3")}>
            {/* The tab heading, not the shared h1, is where a submission's
                landing reads the place (`landing-focus.tsx`): Organization settings names
                no tab, Authentication does. Script-focusable, no ring (§12). */}
            <h2
              tabIndex={-1}
              className="font-bold text-fg text-title outline-none"
              data-landing=""
              data-testid="org-tab-heading"
            >
              {tab}
            </h2>
            {children}
          </div>
        </div>
      </div>
    </main>
  );
}
