import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

/**
 * One API scope an EE module adds beside the core ones. Plain data, spelled
 * with strings: the vocabulary and the checks live in `@matchwire/schema`,
 * which this package does not depend on, and the boot that loaded the module
 * hands the bundle to that package's `installApiScopes`. A bundle with one
 * entry it refuses stops the boot, and the error names the entry.
 *
 * An entry adds a new scope, in a category of the module's own, and says
 * whose consent can grant it. It has no field that touches a core scope, and
 * a core category is refused, so a module can neither move a core scope onto
 * a consent it was not on nor give a core category a verb the core lacks.
 */
export interface ApiScopeContribution {
  /**
   * `<category>:<verb>`: a category of lowercase letters, digits and `_`,
   * starting with a letter, and the verb `read` or `write`. The category is
   * the module's own, never a core one.
   */
  readonly scope: string;
  /**
   * Whose consent can grant the scope, said by which lines exist. A side's
   * key carries that side's consent-screen line keyed by locale — every
   * language the product speaks, and no other — and a side with no key
   * cannot grant the scope. `{}` is a scope only an API key can hold.
   */
  readonly consent: {
    readonly candidate?: Readonly<Record<string, string>>;
    readonly employer?: Readonly<Record<string, string>>;
  };
}

/**
 * The API scopes a loaded EE module adds. Unregistered or empty (community,
 * or a module that adds none): the process has the core scopes only. The
 * reader is the boot itself, in each process that loads the edition, right
 * after the load — the vocabulary is fixed from its first read on, so nothing
 * later can add to it.
 */
export const apiScopeBundleSlot: ExtensionBundleSlot<ApiScopeContribution> =
  declareExtensionSlot("api-scopes");
