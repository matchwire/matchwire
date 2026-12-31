import { redirect } from "react-router";

/**
 * Preserves the retired settings-panel URL as a permanent redirect to the
 * standalone calendar page. Authentication remains owned by the destination.
 */
export function loader() {
  return redirect("/calendar", { status: 301 });
}

export function action() {
  return redirect("/calendar", { status: 301 });
}

export default function SettingsAvailabilityRedirect() {
  return null;
}
