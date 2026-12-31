import { redirect } from "react-router";

/**
 * Preserves the legacy consent deep link as a permanent redirect to the
 * standalone privacy page. Authentication remains owned by the destination.
 */
export function loader() {
  return redirect("/privacy", { status: 301 });
}

export function action() {
  return redirect("/privacy", { status: 301 });
}

export default function ConsentRedirect() {
  return null;
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
