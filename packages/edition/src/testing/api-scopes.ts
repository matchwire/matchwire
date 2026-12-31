import type { ApiScopeContribution } from "../slots/api-scopes";

/**
 * One API scope to put in a bundle: `[oneApiScope(locales)]`. Its name is
 * always `test_ee:read` — a category takes no hyphen — and both consents can
 * grant it. Its line names the side and the language:
 * `test-ee scope, candidate (ja)`. `locales` is the caller's: the languages
 * the product speaks are the vocabulary package's to list, and a line has to
 * exist in every one of them. A test that needs another shape spreads over
 * it: `{ ...oneApiScope(locales), consent: {} }`. Each call returns new plain
 * objects. It holds nothing to call, so it has no `calls`.
 */
export function oneApiScope(locales: readonly string[]): ApiScopeContribution {
  const lines = (side: string) =>
    Object.fromEntries(locales.map((locale) => [locale, `test-ee scope, ${side} (${locale})`]));
  return {
    scope: "test_ee:read",
    consent: { candidate: lines("candidate"), employer: lines("employer") },
  };
}
