import { redirect } from "react-router";
import { candidateSettingsHref } from "../components/settings-params";

/**
 * Preserves the legacy security deep link as a permanent redirect into the
 * settings modal's security tab over candidate home — naming the candidate
 * realm, so a person who also holds a seat lands on the candidate modal.
 * Authentication remains owned by the destination.
 */
export function loader() {
  return redirect(candidateSettingsHref("security"), { status: 301 });
}

export function action() {
  return redirect(candidateSettingsHref("security"), { status: 301 });
}

export default function ProfileSecurityRedirect() {
  return null;
}
