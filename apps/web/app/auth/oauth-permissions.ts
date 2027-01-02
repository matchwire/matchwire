import { CANDIDATE_CONSENT_GROUPS } from "./candidate-consent-groups";
import { consentScopeLabel } from "./consent-scope-label";
import { EVALUATOR_CONSENT_GROUP, STAFF_CONSENT_GROUPS } from "./staff-consent-groups";

export type Seat = "candidate" | "full" | "evaluator";

/**
 * The lines Settings › AI agents lists under a connection: one full line for
 * each permission the stored grant holds, in the order of the seat's areas,
 * and the renewal line when the grant carries it. The consent screen says the
 * same grant in fewer words (`consent-summary.ts`).
 */
export function describeGrant(
  seat: Seat,
  granted: readonly string[],
  added: Readonly<Record<string, string>>,
  translate: (key: string) => string,
) {
  const catalog = seat === "candidate" ? "oauthConsent" : "orgOauthConsent";
  const copy = (key: string) => translate(`${catalog}.${key}`);
  const groups =
    seat === "candidate"
      ? CANDIDATE_CONSENT_GROUPS
      : seat === "full"
        ? STAFF_CONSENT_GROUPS
        : [EVALUATOR_CONSENT_GROUP];
  const mapped = new Set<string>(groups.flatMap((group) => group.scopes));
  const prefix = seat === "evaluator" ? "evaluator." : "";
  const permissions = groups.flatMap((group) =>
    group.scopes
      .filter((scope) => granted.includes(scope))
      .map((scope) => copy(`${prefix}scope.${scope.replace(":", "_")}`)),
  );
  for (const scope of granted) {
    if (mapped.has(scope) || scope === "offline_access") continue;
    permissions.push(
      consentScopeLabel(scope, added, (key) =>
        copy(["openid", "profile", "email"].includes(key) ? `scope.${key}` : "group.other.name"),
      ),
    );
  }
  if (granted.includes("offline_access")) permissions.push(copy("scope.offline_access"));
  // A stored grant can outlive the module that supplied its labels. Count
  // identical descriptions without sending scope identifiers to settings.
  const counts = new Map<string, number>();
  for (const label of permissions) counts.set(label, (counts.get(label) ?? 0) + 1);
  return {
    permissions: Array.from(counts, ([label, count]) =>
      count === 1 ? label : `${label} ×${count}`,
    ),
  };
}
