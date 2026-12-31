/**
 * The key a module's tab is filed under in the component table
 * (`app/edition-web-tab-components.ts`): the seat and the tab, joined by
 * `/`, which neither contains. One pure function, read by the build that
 * writes the table (../edition-web-tabs.ts) and by the screens that read it
 * (components/settings/settings-modal-shell.tsx, routes/job-settings.tsx), so
 * they cannot spell the key differently.
 */
export function editionWebTabKey(seat: string, tab: string): string {
  return `${seat}/${tab}`;
}
