import type { ComponentType } from "react";

/**
 * The component of each fragment an EE module puts at a point, keyed by the
 * point's id. Here it is empty, and it is what a build without
 * `MW_EE_WEB_MODULE` carries: no point has a fragment.
 *
 * A build pointed at a module does not read this file's content. Its
 * configuration answers the file with a table of the module's components
 * instead (../edition-web-fragments.ts), under the same export name, so the
 * components reach the server's code and the browser's alike. Keep this file
 * to the one export: whatever else it held would be gone from such a build.
 */
export const editionWebFragmentComponents: Readonly<Record<string, ComponentType<never>>> = {};
