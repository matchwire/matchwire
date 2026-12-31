import { jobSettingsPanelSeat } from "@matchwire/edition";

/**
 * The job settings tab's panel registry: the ONE definition of which
 * panels exist and in what order — the left rail renders this array in
 * order, the route resolves `?panel=` against it, and a new panel joins the
 * tab by adding ONE entry here plus its section in the route. Order here IS
 * the rail's order (the mock's `PANELS` list), so the registry and the
 * table of contents cannot drift. Order = the mock's rail: application review →
 * interview evaluation, with the app's own application intake kept at the end (the mock
 * has no seat panel). The mock's Webhook panel (ADR-0187) is the EE web
 * bundle's, a panel at the seat below.
 *
 * After the core panels come the panels an EE module adds at the rail's
 * seat, `job-settings.panels` (`jobSettingsPanelSeat`): the build
 * reads them from the module's `tabs` into `editionWebTabs`, and
 * {@link moduleJobSettingsPanels} picks this rail's out, in the module's
 * order. A module's panel is data — its `?panel=` key, its label as
 * `<namespace>:<key>` of the module's catalogs, the test id of its rail
 * link — and one component, rendered with no props, that reads the job's id
 * from the route's params. A build without a module has none, and the rail
 * is the core panels alone.
 */

export const JOB_SETTINGS_PANEL_PARAM = "panel";

export interface JobSettingsPanel {
  /** The `?panel=` value. */
  key: string;
  /** The `jobs` namespace key of the rail label. */
  labelKey: string;
}

export const JOB_SETTINGS_PANELS = [
  { key: "doc-eval", labelKey: "settingsTab.panels.docEval" },
  { key: "interview-eval", labelKey: "settingsTab.panels.interviewEval" },
  { key: "seat", labelKey: "settingsTab.panels.seat" },
] as const satisfies readonly JobSettingsPanel[];

export type JobSettingsPanelKey = (typeof JOB_SETTINGS_PANELS)[number]["key"];

/**
 * Every `?panel=` value this rail answers itself: the panels' keys and the
 * retired single-panel key `eval`, which {@link resolveJobSettingsPanel}
 * sends to the interview lane before it looks at a module's keys — a
 * module's panel under it would build and never open. The build holds a
 * module's tab against this list (`CORE_WEB_TAB_IDS`), the posture of the
 * modals' `SETTINGS_TAB_RESERVED_IDS`.
 */
export const JOB_SETTINGS_PANEL_RESERVED_KEYS: readonly string[] = [
  ...JOB_SETTINGS_PANELS.map((panel) => panel.key),
  "eval",
];

/** One panel an EE module adds to the rail, as the rail renders it. */
export interface JobSettingsModulePanel {
  /** The `?panel=` value: the module tab's `tab`. */
  readonly key: string;
  /** The rail link's label as `<namespace>:<key>` of the module's catalogs. */
  readonly label: string;
  /** The rail link's `data-testid`. */
  readonly testId: string;
}

/** What the build's tab table carries per tab: the fields the rail reads. */
interface EditionWebTab {
  readonly seat: string;
  readonly tab: string;
  readonly label: string;
  readonly testId: string;
}

/**
 * The panels a module added at this rail's seat, in the module's order,
 * from the build's tab table (`editionWebTabs`). Tabs at any other seat are
 * not this rail's. Pure, so the route passes the table in and a test passes
 * its own.
 */
export function moduleJobSettingsPanels(
  tabs: readonly EditionWebTab[],
): readonly JobSettingsModulePanel[] {
  return tabs
    .filter((tab) => tab.seat === jobSettingsPanelSeat.id)
    .map((tab) => ({ key: tab.tab, label: tab.label, testId: tab.testId }));
}

/** The panel a bare `/settings` opens on (the rail's first entry). */
const DEFAULT_JOB_SETTINGS_PANEL: JobSettingsPanelKey = "doc-eval";

/**
 * Resolve a raw `?panel=` value: a core panel's key or one of `moduleKeys`
 * (the keys of the panels a module added, {@link moduleJobSettingsPanels})
 * answers itself; unknown or absent falls back to the default, never a 400.
 * The retired single-panel key `eval` maps to the interview lane (the mock's
 * own deep-link compatibility line) so pre-split links keep landing on the
 * panel they meant. The build refuses a module's panel under a core key, so
 * the two sets never overlap.
 */
export function resolveJobSettingsPanel(
  value: string | null,
  moduleKeys: readonly string[] = [],
): JobSettingsPanelKey | string {
  if (value === "eval") return "interview-eval";
  const found = JOB_SETTINGS_PANELS.find((panel) => panel.key === value);
  if (found !== undefined) return found.key;
  if (value !== null && moduleKeys.includes(value)) return value;
  return DEFAULT_JOB_SETTINGS_PANEL;
}

/** True when the two URLs differ ONLY in `?panel=` (or not at all) — a rail move re-runs no loader. */
export function isPanelOnlyChange(currentUrl: URL, nextUrl: URL): boolean {
  if (currentUrl.pathname !== nextUrl.pathname) return false;
  const withoutPanel = (url: URL) => {
    const params = new URLSearchParams(url.searchParams);
    params.delete(JOB_SETTINGS_PANEL_PARAM);
    return params.toString();
  };
  return withoutPanel(currentUrl) === withoutPanel(nextUrl);
}
