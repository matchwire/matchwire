/**
 * The tabs an EE module adds to the tab rails of the app's screens, as data:
 * the seat each goes to, the value the seat's rail opens it under, its label
 * as `<namespace>:<key>` of the module's catalogs, and the test id its trigger
 * renders under. Here it is empty, and it is what a build without
 * `MW_EE_WEB_MODULE` carries: no seat has a tab.
 *
 * A build pointed at a module does not read this file's content. Its
 * configuration answers the file with the module's tabs instead
 * (../edition-web-tabs.ts), under the same export name, so the tabs reach
 * the server's code and the browser's alike. Keep this file to the one
 * export: whatever else it held would be gone from such a build.
 */
export const editionWebTabs: readonly {
  readonly seat: string;
  readonly tab: string;
  readonly label: string;
  readonly testId: string;
}[] = [];
