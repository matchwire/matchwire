import { requestedDocsLocale, searchLocaleMap } from "@/lib/i18n";
import { source } from "@/lib/source";
import { flexsearchFromSource } from "fumadocs-core/search/flexsearch";

const search = flexsearchFromSource(source, {
  localeMap: searchLocaleMap,
});

export async function GET(request: Request) {
  if (!requestedDocsLocale(request.url)) {
    return Response.json({ error: "A known docs locale is required." }, { status: 400 });
  }
  return search.GET(request);
}
