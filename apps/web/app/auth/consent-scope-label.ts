/**
 * One scope's line on a consent screen: the line a loaded EE module's entry
 * carries when the loader handed one over, else the catalog's line for a core
 * scope, else the scope string itself — a granted scope is never hidden for
 * want of a line.
 */
export function consentScopeLabel(
  scope: string,
  addedLabels: Readonly<Record<string, string>>,
  catalogLabel: (scope: string) => string,
): string {
  // An own-key read: a granted scope is a stored string, and a bare index
  // would answer for a name every object inherits.
  return Object.hasOwn(addedLabels, scope) ? (addedLabels[scope] ?? scope) : catalogLabel(scope);
}
