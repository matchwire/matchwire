import { redirect } from "react-router";

/**
 * Preserves the legacy `/analytics` deep link as a permanent redirect to the
 * employer report. The redirect intentionally drops query parameters.
 * Authentication belongs to the destination.
 */
export function loader() {
  return redirect("/report", { status: 301 });
}

export function action() {
  return redirect("/report", { status: 301 });
}

export default function AnalyticsRedirect() {
  return null;
}
