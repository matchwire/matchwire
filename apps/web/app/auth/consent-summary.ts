import { CANDIDATE_CONSENT_GROUPS } from "./candidate-consent-groups";
import type { Seat } from "./oauth-permissions";
import { STAFF_CONSENT_GROUPS } from "./staff-consent-groups";

/**
 * What a person reads before deciding, in two parts that follow the canon's
 * order of authority (§5): what the app views, which every connection
 * includes, and what it does in the person's place, which the person adds.
 *
 * A line of the second part is drawn only when every scope it names is
 * requested, so a request for part of the vocabulary never reads as more than
 * it is. A line that covers several scopes stands before the lines for each
 * of them alone: the usual request reads as four kinds of act, and a partial
 * one falls back to the lines of the scopes it has.
 */
interface ActLine {
  /** The catalog key under `act.` (`evaluator.act.` for that seat). */
  key: string;
  scopes: readonly string[];
}

const CANDIDATE_ACT_LINES: readonly ActLine[] = [
  { key: "intent_write", scopes: ["intent:write"] },
  { key: "talk", scopes: ["conversation:write", "application:write"] },
  { key: "conversation_write", scopes: ["conversation:write"] },
  { key: "application_write", scopes: ["application:write"] },
  { key: "material_write", scopes: ["material:write"] },
  { key: "settings", scopes: ["profile:write", "notification:write", "disclosure:write"] },
  { key: "profile_write", scopes: ["profile:write"] },
  { key: "notification_write", scopes: ["notification:write"] },
  { key: "disclosure_write", scopes: ["disclosure:write"] },
];

const STAFF_ACT_LINES: readonly ActLine[] = [
  { key: "reach", scopes: ["intent:write", "thread:write"] },
  { key: "intent_write", scopes: ["intent:write"] },
  { key: "thread_write", scopes: ["thread:write"] },
  { key: "selection", scopes: ["pipeline:write", "material:write", "evaluation:write"] },
  { key: "pipeline_write", scopes: ["pipeline:write"] },
  { key: "material_write", scopes: ["material:write"] },
  { key: "evaluation_write", scopes: ["evaluation:write"] },
  { key: "jobs", scopes: ["posting:write", "company:write", "brief:write"] },
  { key: "posting_write", scopes: ["posting:write"] },
  { key: "company_write", scopes: ["company:write"] },
  { key: "brief_write", scopes: ["brief:write"] },
  { key: "org", scopes: ["pool:write", "notification:write"] },
  { key: "pool_write", scopes: ["pool:write"] },
  { key: "notification_write", scopes: ["notification:write"] },
];

const EVALUATOR_ACT_LINES: readonly ActLine[] = [
  { key: "evaluation_write", scopes: ["evaluation:write"] },
  { key: "material_write", scopes: ["material:write"] },
];

export interface ConsentSummary {
  /** The areas the app reads, as one list, or null when it reads none. */
  views: string | null;
  acts: { id: string; text: string }[];
  /**
   * What the two parts above stand for, for whoever asks: every area by its
   * name, and one line for each act, where `acts` joins several into one.
   */
  areas: string[];
  deeds: { id: string; text: string }[];
}

export function summarizeGrant(
  seat: Seat,
  requested: readonly string[],
  language: string,
  translate: (key: string) => string,
  /** The full line of a scope this summary has no line for. */
  fullLine: (scope: string) => string,
): ConsentSummary {
  const catalog = seat === "candidate" ? "oauthConsent" : "orgOauthConsent";
  const copy = (key: string) => translate(`${catalog}.${key}`);
  const list = new Intl.ListFormat(language, { style: "long", type: "conjunction" });

  const groups = seat === "candidate" ? CANDIDATE_CONSENT_GROUPS : STAFF_CONSENT_GROUPS;
  const reads = groups.flatMap((group) =>
    group.scopes.filter((scope): scope is typeof scope => scope.endsWith(":read")),
  );
  const mapped = new Set<string>(reads);
  const named: string[] = [];
  if (seat === "evaluator") {
    if (requested.includes("evaluation:read")) named.push(copy("evaluator.view"));
  } else {
    for (const group of groups)
      if (group.scopes.some((scope) => mapped.has(scope) && requested.includes(scope)))
        named.push(copy(`view.${group.id}`));
  }
  const unmapped =
    seat === "evaluator"
      ? []
      : requested
          .filter((scope) => scope.endsWith(":read") && !mapped.has(scope))
          .map((scope) => fullLine(scope));
  // Every area the seat has: one phrase says more than seven names do.
  const whole = seat !== "evaluator" && reads.every((scope) => requested.includes(scope));
  const viewed = whole ? [copy("view.all"), ...unmapped] : [...named, ...unmapped];
  const capital = (text: string) => text.charAt(0).toLocaleUpperCase(language) + text.slice(1);
  const sentence = (parts: string[]) => (parts.length === 0 ? null : capital(list.format(parts)));

  const open = new Set(requested.filter((scope) => scope.endsWith(":write")));
  const acts: ConsentSummary["acts"] = [];
  const lines =
    seat === "candidate"
      ? CANDIDATE_ACT_LINES
      : seat === "full"
        ? STAFF_ACT_LINES
        : EVALUATOR_ACT_LINES;
  const prefix = seat === "evaluator" ? "evaluator.act." : "act.";
  for (const line of lines) {
    if (!line.scopes.every((scope) => open.has(scope))) continue;
    for (const scope of line.scopes) open.delete(scope);
    acts.push({ id: line.key, text: copy(`${prefix}${line.key}`) });
  }
  // A write this summary has no words for keeps its full line: nothing an
  // approval grants goes unnamed before the person decides.
  for (const scope of open) acts.push({ id: scope.replace(":", "_"), text: fullLine(scope) });

  const deeds: ConsentSummary["deeds"] = [];
  const single = new Set(requested.filter((scope) => scope.endsWith(":write")));
  for (const line of lines) {
    const [scope] = line.scopes;
    if (line.scopes.length !== 1 || scope === undefined || !single.has(scope)) continue;
    single.delete(scope);
    deeds.push({ id: line.key, text: copy(`${prefix}${line.key}`) });
  }
  for (const scope of single) deeds.push({ id: scope.replace(":", "_"), text: fullLine(scope) });

  return { views: sentence(viewed), acts, areas: [...named, ...unmapped].map(capital), deeds };
}
