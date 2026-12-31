import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { JobConditionRowView } from "../lib/job-condition-rows";
import { buildJobConditionRows, JobConditionList } from "./job-condition-list";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

const ROWS: JobConditionRowView[] = [
  { id: "r1", text: "Can work in Hokkaido", state: "applies" },
  { id: "r2", text: "Exclude candidates who want fully remote work", state: "does_not_apply" },
  { id: "r3", text: "Exclude candidates seeking over 15 million yen per year", state: "unknown" },
  { id: "r4", text: "At least three years of professional Go experience", state: "not_automated" },
  { id: "r5", text: "Exclude candidates seeking contract work", state: "paused" },
];

function render(rows: JobConditionRowView[]): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <JobConditionList rows={rows} testId="room-condition-list" />
    </I18nextProvider>,
  );
}

describe("buildJobConditionRows wording and tone for five states", () => {
  it("uses condition-<id>, original item text, Japanese verdict and empty sides", () => {
    const { t } = jaTestInstance();
    expect(buildJobConditionRows(t, ROWS)).toEqual([
      { key: "condition-r1", item: ROWS[0]?.text, verdict: "該当", tone: "outside", sides: [] },
      { key: "condition-r2", item: ROWS[1]?.text, verdict: "該当せず", tone: "within", sides: [] },
      { key: "condition-r3", item: ROWS[2]?.text, verdict: "不明", tone: "neutral", sides: [] },
      {
        key: "condition-r4",
        item: ROWS[3]?.text,
        verdict: "自動処理の対象外",
        tone: "neutral",
        sides: [],
      },
      { key: "condition-r5", item: ROWS[4]?.text, verdict: "停止中", tone: "neutral", sides: [] },
    ]);
  });
});

describe("JobConditionList heading and stack for nonempty lists only", () => {
  it("renders no DOM for zero rows", () => {
    expect(render([])).toBe("");
  });

  it("shows the registered conditions heading and match-row-condition-<id> and match-verdict-condition-<id> for nonempty lists", () => {
    const markup = render(ROWS);
    expect(markup).toContain("登録した条件");
    expect(markup).toContain('data-testid="room-condition-list"');
    for (const row of ROWS) {
      expect(markup).toContain(`data-testid="match-row-condition-${row.id}"`);
      expect(markup).toContain(`data-testid="match-verdict-condition-${row.id}"`);
      expect(markup).toContain(row.text);
    }
    // The stack is the shared MatchList: no table, no sideways scroller.
    expect(markup).not.toContain("<table");
    expect(markup).not.toContain("overflow-x");
  });
});

/** Every non-test `.ts`/`.tsx` under `apps/web/app`, app-relative with forward slashes. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "locales" || name === "+types") continue;
      out.push(...walk(full));
      continue;
    }
    if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
    out.push(relative(APP_DIR, full).split("\\").join("/"));
  }
  return out.sort();
}

// Read during collection so filesystem latency stays outside each test's timeout.
const APP_TEXT = new Map(
  walk(APP_DIR).map((path) => [path, readFileSync(join(APP_DIR, path), "utf-8")] as const),
);
const APP_PATHS = [...APP_TEXT.keys()];
function appText(path: string): string {
  const text = APP_TEXT.get(path);
  if (text === undefined) throw new Error(`${path} was not read at module scope`);
  return text;
}

/** The three module names, as the tail of a specifier (optional extension). */
const CONDITION_MODULE = String.raw`["'](?:[^"']*\/)?(?:job-condition-list|job-condition-rows|job-conditions\.server)(?:\.[jt]sx?)?["']`;

/** A specifier that ENDS at one of the three module names, however it is reached. */
const CONDITION_SPECIFIER = new RegExp(
  String.raw`(?:from|import|require)\s*\(?\s*${CONDITION_MODULE}`,
);

// A re-export can introduce the same dependency as an import.
const CONDITION_REEXPORT = new RegExp(
  String.raw`export\s*(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*${CONDITION_MODULE}`,
);

/**
 * The names the four condition modules publish. A module OTHER than those
 * four that exports one of them again — with or without a `from` clause (an
 * imported name exported by `export { JobConditionList }`) — lends the name
 * to a realm the walk above cannot see. Wrapping the value in a function of
 * another name is the residue a name-based scan cannot close; the render pins
 * and the e2e (AC9) receive that case.
 */
const CONDITION_NAMES = [
  "JobConditionList",
  "buildJobConditionRows",
  "jobConditionRowViews",
  "loadDecisionJobConditionRows",
  "loadJobConditionRowViews",
  "loadJobConditionRows",
];
const CONDITION_NAME_EXPORT = new RegExp(
  String.raw`export\s*\{[^}]*\b(?:${CONDITION_NAMES.join("|")})\b[^}]*\}|export\s+default\s+(?:${CONDITION_NAMES.join("|")})\b`,
);
const CONDITION_MODULE_PATHS = new Set([
  "components/job-condition-list.tsx",
  "lib/job-condition-rows.ts",
  "employer-decisions.server.ts",
  "job-conditions.server.ts",
]);

function expectReexportPositiveControl() {
  expect(CONDITION_REEXPORT.test('export { JobConditionList } from "../job-condition-list";')).toBe(
    true,
  );
  expect(CONDITION_REEXPORT.test('export * from "./lib/job-condition-rows.js";')).toBe(true);
  expect(CONDITION_REEXPORT.test('export * as stack from "../job-condition-list";')).toBe(true);
}

function isNameLender(path: string) {
  return !CONDITION_MODULE_PATHS.has(path) && CONDITION_NAME_EXPORT.test(appText(path));
}

function expectNameExportPositiveControl() {
  expect(CONDITION_NAME_EXPORT.test("export { JobConditionList };")).toBe(true);
  expect(CONDITION_NAME_EXPORT.test("export { a, loadDecisionJobConditionRows as b }")).toBe(true);
  expect(CONDITION_NAME_EXPORT.test("export { loadJobConditionRows };")).toBe(true);
  expect(CONDITION_NAME_EXPORT.test("export default JobConditionList;")).toBe(true);
}

describe("restricting registered conditions to recruiter views", () => {
  it("matches the apps/web/app importers of all three modules to the registry", () => {
    const consumers = APP_PATHS.filter((path) => CONDITION_SPECIFIER.test(appText(path)));
    expect(consumers).toEqual([
      "components/assessment-labels.ts",
      "components/candidate-room/match-card.tsx",
      "components/candidate-room/types.ts",
      "components/decision-detail/staff-context.tsx",
      "components/job-condition-list.tsx",
      "components/list-detail-panel.tsx",
      "employer-decisions.server.ts",
      "job-conditions.server.ts",
      "routes/candidate-detail.tsx",
      "routes/decision-detail.tsx",
      "routes/job-brief.tsx",
    ]);
    // Positive control: the walk sees this very module's own import.
    expect(consumers).toContain("components/job-condition-list.tsx");
    // No module re-exports any of the three: a ledger entry cannot lend its name.
    const reexporters = APP_PATHS.filter((path) => CONDITION_REEXPORT.test(appText(path)));
    expect(reexporters).toEqual([]);
    // The re-export pattern's own positive control (a probe string, never a file).
    expectReexportPositiveControl();
    // Nor does any other module export one of the published names again.
    const nameLenders = APP_PATHS.filter((path) => isNameLender(path));
    expect(nameLenders).toEqual([]);
    expectNameExportPositiveControl();
    // Residue, stated: `export const alias = JobConditionList` (a new name for the
    // same value) is not a re-export by spelling and stays outside this scan —
    // the render pins and the e2e receive it.
    // The sweep's exclusion list names real files (a renamed module would
    // silently widen the sweep to nothing it excludes).
    for (const path of CONDITION_MODULE_PATHS) expect(APP_PATHS).toContain(path);
    // The candidate realm's own modules are not in the set, by name.
    for (const path of [
      "components/decision-detail/candidate-context.tsx",
      "routes/search-job.tsx",
      "decisions.server.ts",
      "candidates.server.ts",
    ]) {
      expect(consumers, path).not.toContain(path);
    }
  });
});
