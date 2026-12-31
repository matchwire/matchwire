import { JOB_SETTINGS_PANEL_RESERVED_KEYS } from "./components/job-settings-panels";
import { SETTINGS_TAB_RESERVED_IDS } from "./components/settings-params";

/**
 * Every tab id the app answers itself, across the seats it declares: the
 * settings modals' tab ids with the retired ids that alias one
 * (`SETTINGS_TAB_RESERVED_IDS`), and the job settings rail's panel keys with
 * the retired key that aliases one (`JOB_SETTINGS_PANEL_RESERVED_KEYS`). The
 * build holds a module's tab against this list
 * (`readEditionWebTabs`, `coreTabs`), whichever seat the tab names: a module's
 * tab under one of these would shadow a panel the app draws itself, and an
 * id is kept to one meaning across the staff screens. One list, read by the
 * build's configuration (the module vite.config.ts evaluates) and by the test
 * that pins what it refuses, so the two cannot drift.
 */
export const CORE_WEB_TAB_IDS: readonly string[] = [
  ...SETTINGS_TAB_RESERVED_IDS,
  ...JOB_SETTINGS_PANEL_RESERVED_KEYS,
];
