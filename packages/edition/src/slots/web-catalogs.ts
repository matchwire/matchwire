/**
 * One namespace of UI copy an EE module adds to the web app's catalog.
 *
 * Not a slot: nothing is registered at boot and the registry never holds
 * these. The module that carries the entries is the one that carries the web
 * routes, and the pages those routes render are fixed when the app is built —
 * so the copy they speak belongs to the build as well, and to the same module.
 * This package holds the entry's type and nothing else.
 */
export interface WebCatalogContribution {
  /**
   * The namespace's name: letters and digits, starting with a letter. It has
   * to be the module's own — a name a core namespace already has is not one an
   * entry may take.
   */
  readonly namespace: string;
  /**
   * Declared by a namespace the sign-up entrance pages speak, for the
   * documents of those pages to carry. Left out, the namespace belongs with
   * the rest of the catalog, which is where a namespace belongs unless an
   * entrance page needs it.
   */
  readonly tier?: "entrance";
  /**
   * The namespace's content in every language the web app speaks, keyed by
   * locale: each of them, and no other.
   */
  readonly locales: Readonly<Record<string, object>>;
}
