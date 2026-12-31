import { redirect } from "react-router";

/**
 * Preserves the legacy intent deep link as a permanent redirect to the
 * standalone conditions page. Authentication remains owned by the destination.
 */
export function loader() {
  return redirect("/conditions", { status: 301 });
}

export function action() {
  return redirect("/conditions", { status: 301 });
}

export default function IntentRedirect() {
  return null;
}
