import { redirect } from "react-router";

/**
 * Preserves the retired settings-panel URL as a permanent redirect to the
 * standalone privacy page. Authentication remains owned by the destination.
 */
export function loader() {
  return redirect("/privacy", { status: 301 });
}

export function action() {
  return redirect("/privacy", { status: 301 });
}

export default function SettingsPrivacyRedirect() {
  return null;
}
