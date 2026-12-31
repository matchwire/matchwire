import type { WebNavItemViewer } from "@matchwire/edition";

/**
 * The `visible` function of each navigation item an EE module adds with one,
 * keyed by the id of the item's route. Here it is empty, and that is what a
 * build without `MW_EE_WEB_MODULE` carries: no item has a condition.
 *
 * A build pointed at a module does not read this file's content. Its
 * configuration answers the file with a table of the module's functions
 * instead (../edition-web-nav.ts), under the same export name. Server-only:
 * these functions read what the server reads, and no module the browser
 * loads imports this one. Keep this file to the one export: whatever else it
 * held would be gone from such a build.
 */
export const editionWebNavVisibility: Readonly<
  Record<string, (viewer: WebNavItemViewer) => unknown>
> = {};
