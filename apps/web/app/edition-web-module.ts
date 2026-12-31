// What a build reads from the EE web module named by `MW_EE_WEB_MODULE`, in
// one evaluation: the routes it adds, as `./routes` read and composed them,
// the catalog namespaces it adds, held against this app's own namespaces and
// languages (../edition-web-catalogs.ts), the fragments it puts at the
// points this app declares (../edition-web-fragments.ts), the navigation
// items it adds at the seats this app declares, held against its own routes
// and catalogs (../edition-web-nav.ts), the tabs it adds at the rails this
// app declares, held against the app's own tab ids across its seats
// (./edition-core-tab-ids.ts) and the module's catalogs
// (../edition-web-tabs.ts), and the directories it has Tailwind read
// (../edition-web-styles.ts). vite.config.ts evaluates this file once, by
// path, and writes what the build states about the module from that
// evaluation alone — so the routes, the catalogs, the fragments, the items,
// the tabs and the directories it builds with come from one read of the
// module, and a bundle any of the six refuses stops the build before anything
// is written.
//
// Only the build's configuration evaluates this file. Nothing the app runs
// imports it: the server reads what the build wrote, never the module.
import { webFragmentPoints, webNavSeats, webTabSeats } from "@matchwire/edition";
import { readEditionWebCatalogs } from "../edition-web-catalogs";
import { readEditionWebFragments } from "../edition-web-fragments";
import { readEditionWebNavItems } from "../edition-web-nav";
import { readEditionWebStyleSources } from "../edition-web-styles";
import { readEditionWebTabs } from "../edition-web-tabs";
import { CORE_WEB_TAB_IDS } from "./edition-core-tab-ids";
import { I18N_NAMESPACES, SUPPORTED_LOCALES } from "./i18n/config";
import { editionWebRoutes } from "./routes";

export { editionWebRoutes };

export const editionWebCatalogs = await readEditionWebCatalogs(process.env, {
  coreNamespaces: I18N_NAMESPACES,
  locales: SUPPORTED_LOCALES,
});

export const editionWebFragments = await readEditionWebFragments(process.env, {
  points: webFragmentPoints,
});

export const editionWebNavItems = await readEditionWebNavItems(process.env, {
  seats: webNavSeats,
  routes: editionWebRoutes,
  catalogs: editionWebCatalogs,
});

export const editionWebTabs = await readEditionWebTabs(process.env, {
  seats: webTabSeats,
  coreTabs: CORE_WEB_TAB_IDS,
  catalogs: editionWebCatalogs,
});

export const editionWebStyleSources = await readEditionWebStyleSources(process.env);
