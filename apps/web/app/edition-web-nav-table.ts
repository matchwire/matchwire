/**
 * The navigation items an EE module adds, as data: the seat each goes to, the
 * id of the module's route it leads to, the pathname it links to, its label
 * as `<namespace>:<key>` of the module's catalogs, and the test id it renders
 * under. Here it is empty, and it is what a build without `MW_EE_WEB_MODULE`
 * carries: no seat has an item.
 *
 * A build pointed at a module does not read this file's content. Its
 * configuration answers the file with the module's items instead
 * (../edition-web-nav.ts), under the same export name, so the items reach the
 * server's code and the browser's alike. Keep this file to the one export:
 * whatever else it held would be gone from such a build.
 */
export const editionWebNavItems: readonly {
  readonly seat: string;
  readonly route: string;
  readonly to: string;
  readonly label: string;
  readonly testId: string;
}[] = [];
