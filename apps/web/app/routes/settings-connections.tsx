import { redirect } from "react-router";
import { candidateSettingsHref } from "../components/settings-params";

/**
 * Preserves the retired settings-panel URL as a permanent redirect into the
 * settings modal's connections tab over candidate home — naming the
 * candidate realm, so a person who also holds a seat lands on the candidate
 * modal. Authentication remains owned by the destination.
 */
export function loader() {
  return redirect(candidateSettingsHref("connections"), { status: 301 });
}

export function action() {
  return redirect(candidateSettingsHref("connections"), { status: 301 });
}

export default function SettingsConnectionsRedirect() {
  return null;
}
