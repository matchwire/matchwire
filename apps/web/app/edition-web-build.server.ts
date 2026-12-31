/**
 * What this build states about the EE web module it was made with
 * (../edition-web-routes.ts writes it): `null` for a build made without
 * `MW_EE_WEB_MODULE`, and otherwise the id and the path of each route the
 * build joined to the core table — an empty list when the module added none
 * — with `formContentTypeGate: "exempt"` on a route that declared it.
 *
 * Server-only: the value is substituted into this module when the app is
 * built, and nothing the browser loads imports it.
 */
export interface EditionWebBuild {
  readonly routes: readonly {
    readonly id: string;
    readonly path: string;
    readonly formContentTypeGate?: "exempt";
  }[];
}

/** Read one written fact. A value that is not the fact's shape means a broken build, and throws. */
export function parseEditionWebBuild(written: unknown): EditionWebBuild | null {
  if (written === undefined || written === "") return null;
  let fact: unknown;
  try {
    fact = JSON.parse(written as string);
  } catch (error) {
    throw new Error("The EE web module fact written into this build is not JSON.", {
      cause: error,
    });
  }
  const routes = (fact as { routes?: unknown } | null)?.routes;
  if (!Array.isArray(routes)) {
    throw new Error("The EE web module fact written into this build carries no `routes` array.");
  }
  return { routes };
}

/** The fact of the build this server is running. */
export function editionWebBuild(): EditionWebBuild | null {
  return parseEditionWebBuild(import.meta.env.MW_EDITION_WEB_BUILD);
}
