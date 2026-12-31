import { isSupportedLocale } from "../i18n/config";
import { REST_CATALOG_CACHE_CONTROL } from "../i18n/entrance";
import { restCatalogVersion, restChainResources } from "../i18n/resources.server";
import type { Route } from "./+types/api-i18n";

/**
 * The rest of a sign-up entrance document's catalog (ADR-0099): every namespace the entrance tier left
 * out, for one locale's resolution chain. Anonymous and the same for every visitor — it reads no
 * session and writes no cookie. The address names the content, so a successful answer is cacheable
 * for good; a locale this build does not speak, or a name from another build, is a 404 and the
 * browser falls back to a document navigation (`i18n/whole-catalog-gate.tsx`).
 */
export async function loader({ params }: Route.LoaderArgs) {
  const { locale, version } = params;
  if (!isSupportedLocale(locale) || version !== restCatalogVersion(locale)) {
    return new Response(null, { status: 404 });
  }
  return Response.json(restChainResources(locale), {
    headers: { "Cache-Control": REST_CATALOG_CACHE_CONTROL },
  });
}
