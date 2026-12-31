import { redirect } from "react-router";
import { signOutCandidateHeaders } from "../session.server";
import type { Route } from "./+types/signout";

/**
 * Revoke the candidate session: better-auth deletes the DB session
 * and clears its cookie. Realm-scoped by construction — a staff session in
 * the same browser is untouched (`/org/signout` is its counterpart).
 * POST only; GET just bounces.
 */
export async function action({ request }: Route.ActionArgs) {
  return redirect("/signin", { headers: await signOutCandidateHeaders(request) });
}

export async function loader(_: Route.LoaderArgs) {
  throw redirect("/signin");
}
