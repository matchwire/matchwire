import { redirect } from "react-router";
import { candidateSettingsHref } from "../components/settings-params";

/**
 * Preserve `/connections` deep links with a permanent redirect into the
 * settings modal's connections tab over candidate home — one hop, never
 * through the retired settings-panel stub, and naming the candidate realm so
 * a person who also holds a seat lands on the candidate modal. Authorization
 * belongs to the destination, so this route reads no session.
 */
export function loader() {
  return redirect(candidateSettingsHref("connections"), { status: 301 });
}

export function action() {
  return redirect(candidateSettingsHref("connections"), { status: 301 });
}

export default function ConnectionsRedirect() {
  return null;
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
