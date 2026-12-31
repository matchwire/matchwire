import { redirect } from "react-router";

/**
 * The standalone JSON Resume import page is retired; the import
 * tray in the /profile workspace rail is the ONE import surface (files /
 * URLs, one batch, one review). The route stays as a permanent
 * redirect so bookmarks and old links keep working. The merge
 * semantics live on in the tray's conflict review (existing-wins
 * refined to field granularity).
 */
export function loader() {
  return redirect("/profile", { status: 301 });
}

export function action() {
  return redirect("/profile", { status: 301 });
}

export default function ProfileImportRedirect() {
  return null;
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
