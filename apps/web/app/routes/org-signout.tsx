import { redirect } from "react-router";
import { signOutStaffHeaders } from "../staff-session.server";
import type { Route } from "./+types/org-signout";

/**
 * Revoke only the staff session; the candidate session in the same
 * browser is untouched — one signout never crosses realms. POST only.
 */
export async function action({ request }: Route.ActionArgs) {
  return redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
}

export async function loader(_: Route.LoaderArgs) {
  throw redirect("/org/signin");
}
