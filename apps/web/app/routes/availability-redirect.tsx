import { redirect } from "react-router";

/**
 * Preserves the retired /availability URL as a permanent redirect to the
 * calendar page. Authentication remains owned by the destination.
 */
export function loader() {
  return redirect("/calendar", { status: 301 });
}

export function action() {
  return redirect("/calendar", { status: 301 });
}

export default function AvailabilityRedirect() {
  return null;
}
