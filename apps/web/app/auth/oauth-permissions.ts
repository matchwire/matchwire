import type { ConsentGroupData } from "../components/auth/consent-card";
import { CANDIDATE_CONSENT_GROUPS } from "./candidate-consent-groups";
import { consentScopeLabel } from "./consent-scope-label";
import { EVALUATOR_CONSENT_GROUP, STAFF_CONSENT_GROUPS } from "./staff-consent-groups";

export type Seat = "candidate" | "full" | "evaluator";

export function describeGrant(
  seat: Seat,
  granted: readonly string[],
  added: Readonly<Record<string, string>>,
  translate: (key: string) => string,
  view: "settings" | Record<string, ConsentGroupData["icon"]>,
) {
  const icons = view === "settings" ? {} : view;
  const catalog = seat === "candidate" ? "oauthConsent" : "orgOauthConsent";
  const copy = (key: string) => translate(`${catalog}.${key}`);
  const groups =
    seat === "candidate"
      ? CANDIDATE_CONSENT_GROUPS
      : seat === "full"
        ? STAFF_CONSENT_GROUPS
        : [EVALUATOR_CONSENT_GROUP];
  const mapped = new Set<string>(groups.flatMap((group) => group.scopes));
  const lines = groups.flatMap((group) => {
    const scopes = group.scopes.filter((scope) => granted.includes(scope));
    if (!scopes.length) return [];
    const read = scopes.some((scope) => scope.endsWith(":read"));
    const write = scopes.some((scope) => scope.endsWith(":write"));
    const prefix = seat === "evaluator" ? "evaluator." : "";
    return [
      {
        id: group.id,
        icon: icons[group.id],
        name: copy(seat === "evaluator" ? "evaluator.group.name" : `group.${group.id}.name`),
        verb: copy(`verbs.${read && write ? "both" : read ? "read" : "write"}`),
        scopes: scopes.map((scope) => {
          const key = scope.replace(":", "_");
          const label = copy(`${prefix}scope.${key}`);
          const summary =
            seat !== "evaluator" && scope.endsWith(":write") ? copy(`purpose.${key}`) : label;
          return { scope, label, summary };
        }),
      },
    ];
  });
  const other = granted
    .filter((scope) => !mapped.has(scope) && scope !== "offline_access")
    .map((scope) => {
      const label = consentScopeLabel(scope, added, (key) =>
        ["openid", "profile", "email"].includes(key)
          ? copy(`scope.${key}`)
          : view === "settings"
            ? copy("group.other.name")
            : key,
      );
      return { scope, label };
    });
  const details: ConsentGroupData[] = [...lines];
  if (other.length)
    details.push({ id: "other", icon: icons.other, name: copy("group.other.name"), scopes: other });
  const purposes = lines.map(({ id, icon, scopes }) => ({
    id,
    icon,
    text: scopes.map((row) => row.summary).join("\n"),
  }));
  const permissions = details.flatMap((group) => group.scopes.map((row) => row.label));
  if (granted.includes("offline_access")) permissions.push(copy("scope.offline_access"));
  // A stored grant can outlive the module that supplied its labels. Count
  // identical descriptions without sending scope identifiers to settings.
  const counts = new Map<string, number>();
  for (const label of permissions) counts.set(label, (counts.get(label) ?? 0) + 1);
  return {
    groups: details,
    purposes,
    permissions: Array.from(counts, ([label, count]) =>
      count === 1 ? label : `${label} ×${count}`,
    ),
  };
}
