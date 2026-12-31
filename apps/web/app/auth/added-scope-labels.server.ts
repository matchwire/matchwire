import {
  type ApiScopeConsentSide,
  addedApiScopeConsentLabels,
  type SupportedLocale,
} from "@matchwire/schema";

/**
 * The consent-screen lines of the granted scopes a loaded EE module added,
 * for one side's consent screen in the request's language, keyed by scope.
 *
 * A core scope's line is the catalog's (`auth:oauthConsent.scope.*`,
 * `auth:orgOauthConsent.scope.*`); an added scope's line is the one its entry
 * carries, and only the server has it — the browser's copy of
 * `@matchwire/schema` has the core scopes only. Empty with no module, or when
 * the grant holds no added scope.
 */
export function grantedAddedScopeLabels(
  side: ApiScopeConsentSide,
  locale: SupportedLocale,
  granted: readonly string[],
): Record<string, string> {
  const labels = addedApiScopeConsentLabels(side, locale);
  return Object.fromEntries(
    granted.flatMap((scope) => {
      // An own-key read: a granted scope is a stored string.
      const label = Object.hasOwn(labels, scope) ? labels[scope] : undefined;
      return label === undefined ? [] : [[scope, label]];
    }),
  );
}
