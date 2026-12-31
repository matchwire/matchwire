import type { ComponentType } from "react";

/**
 * The panel component of each tab an EE module adds, keyed by the seat and
 * the tab (`editionWebTabKey`). Here it is empty, and it is what a build
 * without `MW_EE_WEB_MODULE` carries: no tab has a panel.
 *
 * A build pointed at a module does not read this file's content. Its
 * configuration answers the file with a table of the module's components
 * instead (../edition-web-tabs.ts), under the same export name, so the
 * components reach the server's code and the browser's alike. Keep this
 * file to the one export: whatever else it held would be gone from such a
 * build.
 */
export const editionWebTabComponents: Readonly<
  Record<string, ComponentType<Record<never, never>>>
> = {};
