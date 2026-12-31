import { getDb, getOrgMembership } from "@matchwire/db";
import { data } from "react-router";
import { requireStaffSession } from "../staff-session.server";
import { loadStaffHome } from "../home-staff.server";
import { getInstance } from "../i18n/i18next.server";
import { keepThroughTimedReread } from "../lib/timed-reread";
import type { Route } from "./+types/org-home";
import { StaffHomeContent } from "./home";

/**
 * The staff home at `/org`. It sits INSIDE the staff shell layout,
 * so the layout draws `AppShell`, the signed-out bounce and the error face;
 * this route draws the home's content only. The account-state gates belong to
 * each child loader (the layout checks only that a session exists), so the
 * loader calls `requireStaffSession` itself. That gate asks the session
 * only, and the home hands out hiring data, so the loader reads the roster
 * row before it reads anything else (ADR-0185): without one the layout's
 * error face draws the same 403 the full-staff gate answers. Any role on the
 * roster passes — an evaluator lands here too, and `loadStaffHome` withholds
 * the board from them.
 */
export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const membership = await getOrgMembership(
    getDb(),
    { organizationId: session.organizationId },
    { personId: session.personId },
  );
  if (membership === null) throw data(t("org:forbidden.notOrgMember"), { status: 403 });
  return { metaTitle: t("home:staffHome.metaTitle"), ...(await loadStaffHome(session, request)) };
}

/**
 * The clock's re-read of this page, cut off before the server's answer,
 * leaves the page as it is (D-295): the answer is the data the router
 * already holds. Every other failed read is thrown on as it came.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(["routes/org-home"], request, serverLoader);
}

export default function OrgHome({ loaderData }: Route.ComponentProps) {
  return <StaffHomeContent {...loaderData} />;
}

// `?panel=` and `?settings=`-only moves re-run no loader, exactly as on `/`.
export { shouldRevalidate } from "./home";
