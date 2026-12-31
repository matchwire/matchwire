/**
 * The server-side function of each fragment an EE module puts at a point,
 * keyed by the point's id: the `load` of a fragment at a point that loads,
 * and the function that answers a text point's sentence. Here both are
 * empty, and that is what a build without `MW_EE_WEB_MODULE` carries: no
 * point has anything to load, and no text point has words.
 *
 * A build pointed at a module does not read this file's content. Its
 * configuration answers the file with tables of the module's functions
 * instead (../edition-web-fragments.ts), under the same export names.
 * Server-only: these functions read what the server reads, and no module the
 * browser loads imports this one. Keep this file to the two exports:
 * whatever else it held would be gone from such a build.
 */
export const editionWebFragmentLoads: Readonly<Record<string, (args: never) => unknown>> = {};

export const editionWebFragmentTexts: Readonly<Record<string, (args: never) => unknown>> = {};
