import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JOB_SETTINGS_PANEL_RESERVED_KEYS } from "./app/components/job-settings-panels";
import { SETTINGS_TAB_RESERVED_IDS } from "./app/components/settings-params";
import { CORE_WEB_TAB_IDS } from "./app/edition-core-tab-ids";
import { jobSettingsPanelSeat, type WebTabContribution } from "@matchwire/edition";
import { oneWebCatalog, oneWebTab, testEeTabSeat } from "@matchwire/edition/testing";
import ts from "typescript";
import { build, type Plugin, type Rollup } from "vite";
import { describe, expect, it, vi } from "vitest";
import { editionWebTabKey } from "./app/edition-web-tab-key";
import {
  EDITION_WEB_TAB_COMPONENTS_FILE,
  EDITION_WEB_TAB_TABLE_FILE,
  EDITION_WEB_TABS_PLUGIN,
  type EditionWebTabsRules,
  editionWebTabComponentsSource,
  editionWebTabsPlugin,
  editionWebTabTableSource,
  readEditionWebTabs,
} from "./edition-web-tabs";

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./app/testing/${name}`, import.meta.url));

const COMPONENT_FILE = fixture("edition-web-tab-fixture.tsx");
const MODULE = "test-ee-web-module";
const LOCALES = ["en", "ja"];

/** The bundle's own catalogs: `testEeCatalog` with `word`, and one with a nested key and a hole. */
const CATALOGS = [
  oneWebCatalog(LOCALES),
  {
    namespace: "testEeNested",
    locales: {
      en: { tab: { page: "Page", only: "English only" }, count: 3 },
      ja: { tab: { page: "ページ" }, count: 3 },
    },
  },
];

const RULES: EditionWebTabsRules = {
  seats: [testEeTabSeat],
  coreTabs: SETTINGS_TAB_RESERVED_IDS,
  catalogs: CATALOGS,
};

/** An import seam that answers with `tabs` and remembers what it was asked for. */
function moduleWith(tabs: unknown) {
  const importModule = vi.fn(async (_specifier: string) => ({ tabs }));
  return { importModule, env: { MW_EE_WEB_MODULE: MODULE } };
}

const one = (): WebTabContribution =>
  oneWebTab(testEeTabSeat, {
    tab: "test-ee",
    label: "testEeCatalog:word",
    testId: "settings-tab-test-ee",
    component: COMPONENT_FILE,
  });
const second = (): WebTabContribution =>
  oneWebTab(testEeTabSeat, {
    tab: "test-ee-second",
    label: "testEeNested:tab.page",
    testId: "settings-tab-test-ee-second",
    component: COMPONENT_FILE,
  });

async function read(tabs: unknown, rules: EditionWebTabsRules = RULES) {
  const { importModule, env } = moduleWith(tabs);
  return await readEditionWebTabs(env, { ...rules, importModule });
}

describe("readEditionWebTabs", () => {
  it("answers no tabs and imports nothing when the variable is unset or empty", async () => {
    for (const env of [{}, { MW_EE_WEB_MODULE: "" }]) {
      const importModule = vi.fn(async () => ({ tabs: [one()] }));
      await expect(readEditionWebTabs(env, { ...RULES, importModule })).resolves.toEqual([]);
      expect(importModule).not.toHaveBeenCalled();
    }
  });

  it("imports the variable's value verbatim and answers the module's tabs, checked copies in the module's order", async () => {
    const { importModule, env } = moduleWith([one(), second()]);
    const tabs = await readEditionWebTabs(env, { ...RULES, importModule });
    expect(importModule).toHaveBeenCalledWith(MODULE);
    expect(tabs).toStrictEqual([one(), second()]);
    expect(Object.getPrototypeOf(tabs[0])).toBe(Object.prototype);
  });

  it("a module that cannot be imported: names the variable and the specifier, keeps the cause", async () => {
    const cause = new Error("no such module");
    const importModule = vi.fn(async () => {
      throw cause;
    });
    const attempt = readEditionWebTabs({ MW_EE_WEB_MODULE: MODULE }, { ...RULES, importModule });
    await expect(attempt).rejects.toThrow(
      'MW_EE_WEB_MODULE is set but its module could not be imported (specifier: "test-ee-web-module")',
    );
    await expect(attempt).rejects.toHaveProperty("cause", cause);
  });

  it("answers no tabs for a module that lists none", async () => {
    await expect(read([])).resolves.toEqual([]);
  });

  it("refuses a module without a `tabs` array, naming the export", async () => {
    for (const tabs of [undefined, null, "developer", { tab: "x" }]) {
      await expect(read(tabs)).rejects.toThrow(
        "MW_EE_WEB_MODULE names a module whose `tabs` is not an array — the module exports `tabs`",
      );
    }
  });
});

describe("a malformed entry refuses the bundle, naming where", () => {
  it.each([
    ["a string", "developer", "carries a malformed entry (item 0)"],
    ["null", null, "carries a malformed entry (item 0)"],
    ["an array", [], "carries a malformed entry (item 0)"],
    [
      "a field no tab has",
      { ...one(), load: "/abs/load.server.ts" },
      "carries an entry with a field no tab has (item 0: `load`)",
    ],
    ["a missing seat", { ...one(), seat: undefined }, "carries a tab without `seat` (item 0"],
    ["an empty tab", { ...one(), tab: "" }, 'carries a tab without `tab` (item 0: "")'],
    ["a numeric label", { ...one(), label: 1 }, "carries a tab without `label` (item 0"],
    ["a missing testId", { ...one(), testId: undefined }, "carries a tab without `testId`"],
    [
      "a missing component",
      { ...one(), component: undefined },
      "carries a tab without `component`",
    ],
    [
      "a capitalised tab id",
      { ...one(), tab: "Developer" },
      "carries a tab with a malformed `tab`",
    ],
    ["a dotted tab id", { ...one(), tab: "a.b" }, "carries a tab with a malformed `tab`"],
    [
      "a malformed testId",
      { ...one(), testId: "Settings Tab" },
      "carries a tab with a malformed `testId` (item 0",
    ],
    [
      "a relative component",
      { ...one(), component: "app/testing/edition-web-tab-fixture.tsx" },
      "carries a tab whose `component` is not the absolute path of a file",
    ],
    [
      "a component that is not there",
      { ...one(), component: `${COMPONENT_FILE}.missing` },
      "carries a tab whose `component` is not the absolute path of a file",
    ],
  ])("%s", async (_name, entry, detail) => {
    await expect(read([entry])).rejects.toThrow(detail);
  });

  it("a hole in the array", async () => {
    const holed: unknown[] = [one()];
    holed[2] = second();
    await expect(read(holed)).rejects.toThrow("carries a malformed entry (item 1)");
  });

  it("returns none of a refused bundle, the well-formed entries included", async () => {
    await expect(read([one(), "x"])).rejects.toThrow("The bundle is refused whole");
  });
});

describe("a tab goes to a declared seat, under an id of its own", () => {
  it("refuses a tab for a seat the app does not declare, naming it and the declared ones", async () => {
    await expect(read([{ ...one(), seat: "candidate-settings.tabs" }])).rejects.toThrow(
      'carries a tab for a seat the app does not declare (item 0, "test-ee": "candidate-settings.tabs") — a tab goes to one of the app\'s seats: test-ee.tabs.',
    );
  });

  it("refuses every tab when the app declares no seat, and takes the empty bundle", async () => {
    await expect(read([one()], { ...RULES, seats: [] })).rejects.toThrow("it declares none");
    await expect(read([], { ...RULES, seats: [] })).resolves.toEqual([]);
  });

  it.each(SETTINGS_TAB_RESERVED_IDS)(
    "refuses a tab under the app's own id %s (an alias included), naming the app's ids",
    async (tab) => {
      await expect(read([{ ...one(), tab }])).rejects.toThrow(
        `carries a tab under one of the app's own tab ids (item 0, "${tab}") — the app draws that tab itself`,
      );
    },
  );

  it("the app's own ids are the modals' reserved ids and the job settings rail's panel keys with the retired `eval`, so a panel under `seat` or `eval` at the job settings rail is refused with the bundle", async () => {
    expect(CORE_WEB_TAB_IDS).toEqual([
      ...SETTINGS_TAB_RESERVED_IDS,
      ...JOB_SETTINGS_PANEL_RESERVED_KEYS,
    ]);
    expect(CORE_WEB_TAB_IDS).toContain("seat");
    expect(CORE_WEB_TAB_IDS).toContain("eval");
    const rules = { ...RULES, seats: [jobSettingsPanelSeat], coreTabs: CORE_WEB_TAB_IDS };
    const panel = oneWebTab(jobSettingsPanelSeat, {
      tab: "test-ee",
      label: "testEeCatalog:word",
      testId: "settings-panel-link-test-ee",
      component: COMPONENT_FILE,
    });
    await expect(read([panel], rules)).resolves.toEqual([panel]);
    await expect(read([panel, { ...panel, tab: "seat" }], rules)).rejects.toThrow(
      'carries a tab under one of the app\'s own tab ids (item 1, "seat") — the app draws that tab itself',
    );
    // The retired key: the rail sends it to the interview lane before it reads
    // a module's keys, so a panel under it would build and never open.
    await expect(read([panel, { ...panel, tab: "eval" }], rules)).rejects.toThrow(
      'carries a tab under one of the app\'s own tab ids (item 1, "eval") — the app draws that tab itself',
    );
  });

  it("refuses two tabs under one id at one seat", async () => {
    await expect(read([one(), { ...second(), tab: "test-ee" }])).rejects.toThrow(
      'carries two tabs under one id at one seat (item 1, "test-ee")',
    );
  });

  it("refuses two tabs under one test id", async () => {
    await expect(read([one(), { ...second(), testId: "settings-tab-test-ee" }])).rejects.toThrow(
      'carries two tabs under one `testId` (item 1, "test-ee-second": "settings-tab-test-ee")',
    );
  });

  it("throws on a seat declared twice, and says the mistake is the app's", async () => {
    await expect(
      read([one()], { ...RULES, seats: [testEeTabSeat, { ...testEeTabSeat }] }),
    ).rejects.toThrow('The web app declares the tab seat "test-ee.tabs" twice');
  });
});

describe("a tab's label is a key of the module's own catalogs, in every language", () => {
  it.each([
    [
      "no namespace",
      "word",
      'carries a tab with a malformed `label` (item 0, "test-ee": "word") — a label is "<namespace>:<key>"',
    ],
    ["an empty key", "testEeCatalog:", "carries a tab with a malformed `label`"],
    [
      "a namespace the module does not add",
      "elsewhere:word",
      'carries a tab whose label names a namespace the module does not add (item 0, "test-ee": "elsewhere") — the namespace is one of the module\'s own `catalogs`: testEeCatalog, testEeNested.',
    ],
    [
      "a key one language lacks",
      "testEeNested:tab.only",
      'carries a tab whose label is not a sentence of every language (item 0, "test-ee": "testEeNested:tab.only" has no string under "tab.only" in ja) — a label\'s key is in each language the namespace holds.',
    ],
    [
      "a key that is not a string",
      "testEeNested:count",
      "carries a tab whose label is not a sentence of every language",
    ],
  ])("refuses %s", async (_name, label, detail) => {
    await expect(read([{ ...one(), label }])).rejects.toThrow(detail);
  });

  it("follows a nested key that every language has", async () => {
    await expect(read([second()])).resolves.toStrictEqual([second()]);
  });
});

/** The names a table source exports, read with TypeScript's parser. */
function exportedNames(source: string): string[] {
  const file = ts.createSourceFile("table.ts", source, ts.ScriptTarget.ES2022, true);
  const names: string[] = [];
  for (const statement of file.statements) {
    if (
      ts.isVariableStatement(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        names.push(declaration.name.getText(file));
      }
    }
  }
  return names.sort();
}

const TABS: readonly WebTabContribution[] = [one(), second()];

/** What the plugin's `load` answers for a module id. */
function answerOf(id: string): unknown {
  const { load } = editionWebTabsPlugin(TABS);
  if (typeof load !== "function") throw new Error("the plugin no longer has a load function");
  return Reflect.apply(load, undefined, [id]);
}

describe("editionWebTabsPlugin answers the app's two table files", () => {
  it("is named, and runs before the plugins that would read the files themselves", () => {
    const plugin = editionWebTabsPlugin(TABS);
    expect(plugin.name).toBe(EDITION_WEB_TABS_PLUGIN);
    expect(plugin.enforce).toBe("pre");
  });

  it("answers the tab table with every tab as data, `component` left out, under the file's own export name", () => {
    const answer = answerOf(EDITION_WEB_TAB_TABLE_FILE);
    expect(answer).toBe(editionWebTabTableSource(TABS));
    expect(exportedNames(answer as string)).toEqual(
      exportedNames(readFileSync(EDITION_WEB_TAB_TABLE_FILE, "utf8")),
    );
    expect(answer).toBe(
      "export const editionWebTabs = [\n" +
        '  {"seat":"test-ee.tabs","tab":"test-ee","label":"testEeCatalog:word","testId":"settings-tab-test-ee"},\n' +
        '  {"seat":"test-ee.tabs","tab":"test-ee-second","label":"testEeNested:tab.page","testId":"settings-tab-test-ee-second"},\n' +
        "];\n",
    );
    expect(answer).not.toContain(COMPONENT_FILE);
    expect(answer).not.toContain("import ");
  });

  it("answers the component table with each component by seat and tab, one import per file, under the file's own export name", () => {
    const answer = answerOf(EDITION_WEB_TAB_COMPONENTS_FILE);
    expect(answer).toBe(editionWebTabComponentsSource(TABS));
    expect(exportedNames(answer as string)).toEqual(
      exportedNames(readFileSync(EDITION_WEB_TAB_COMPONENTS_FILE, "utf8")),
    );
    expect(answer).toBe(
      `import file0 from ${JSON.stringify(COMPONENT_FILE)};\n` +
        "export const editionWebTabComponents = {\n" +
        `  ${JSON.stringify(editionWebTabKey("test-ee.tabs", "test-ee"))}: file0,\n` +
        `  ${JSON.stringify(editionWebTabKey("test-ee.tabs", "test-ee-second"))}: file0,\n` +
        "};\n",
    );
    expect(editionWebTabKey("test-ee.tabs", "test-ee")).toBe("test-ee.tabs/test-ee");
  });

  it("answers the same table however the file's id is suffixed", () => {
    expect(answerOf(`${EDITION_WEB_TAB_TABLE_FILE}?v=1`)).toBe(editionWebTabTableSource(TABS));
  });

  it.each([
    ["the file the tabs are read by", fixture("../../edition-web-tabs.ts")],
    ["a component file the table imports", COMPONENT_FILE],
    ["a file that only begins like the table", `${EDITION_WEB_TAB_TABLE_FILE}x`],
    ["the navigation table", fixture("../edition-web-nav-table.ts")],
    ["a virtual module", "\0virtual:edition-web-tab-table"],
  ])("answers nothing for any other file: %s", (_name, id) => {
    expect(answerOf(id)).toBeNull();
  });

  it("an empty bundle's tables are the empty files' equals", () => {
    expect(editionWebTabTableSource([])).toBe("export const editionWebTabs = [\n];\n");
    expect(editionWebTabComponentsSource([])).toBe(
      "export const editionWebTabComponents = {\n};\n",
    );
  });
});

describe("the plugin resolves the component table's imports to the files the tabs named", () => {
  function resolved(plugin: Plugin, source: string, importer: string | undefined): unknown {
    const { resolveId } = plugin;
    if (typeof resolveId !== "function") throw new Error("the plugin no longer resolves ids");
    return Reflect.apply(resolveId, undefined, [source, importer, {}]);
  }

  const plugin = editionWebTabsPlugin(TABS);

  it("answers a component file imported from the component table with that file's real path", () => {
    expect(resolved(plugin, COMPONENT_FILE, EDITION_WEB_TAB_COMPONENTS_FILE)).toBe(
      realpathSync.native(COMPONENT_FILE),
    );
    expect(resolved(plugin, COMPONENT_FILE, `${EDITION_WEB_TAB_COMPONENTS_FILE}?v=1`)).toBe(
      realpathSync.native(COMPONENT_FILE),
    );
  });

  it.each([
    ["a component file imported from the tab table", COMPONENT_FILE, EDITION_WEB_TAB_TABLE_FILE],
    ["a component file imported from any other module", COMPONENT_FILE, fixture("../root.tsx")],
    ["a component file with no importer", COMPONENT_FILE, undefined],
    [
      "another file imported from the table",
      fixture("../root.tsx"),
      EDITION_WEB_TAB_COMPONENTS_FILE,
    ],
    ["a package imported from the table", "react", EDITION_WEB_TAB_COMPONENTS_FILE],
  ])("resolves nothing else: %s", (_name, source, importer) => {
    expect(resolved(plugin, source, importer)).toBeNull();
  });
});

describe("a Vite build through the plugin carries the tabs and the component", () => {
  async function bundled(entry: string, withPlugin: boolean): Promise<string> {
    const output = (await build({
      configFile: false,
      root: fileURLToPath(new URL(".", import.meta.url)),
      logLevel: "silent",
      plugins: withPlugin ? [editionWebTabsPlugin(TABS)] : [],
      build: { write: false, minify: false, ssr: entry },
    })) as Rollup.RollupOutput;
    return output.output.map((chunk) => ("code" in chunk ? chunk.code : "")).join("\n");
  }

  // What the component fixture alone spells.
  const COMPONENT_MARK = "test-ee-tab-panel";

  it("the tab table carries the tabs as data and no component", async () => {
    const code = await bundled(EDITION_WEB_TAB_TABLE_FILE, true);
    expect(code).toContain('"settings-tab-test-ee-second"');
    expect(code).not.toContain(COMPONENT_MARK);
  });

  it("the component table carries the component under the seat and tab", async () => {
    const code = await bundled(EDITION_WEB_TAB_COMPONENTS_FILE, true);
    expect(code).toContain(COMPONENT_MARK);
    expect(code).toContain('"test-ee.tabs/test-ee"');
  });

  it("without the plugin neither table carries either", async () => {
    for (const entry of [EDITION_WEB_TAB_TABLE_FILE, EDITION_WEB_TAB_COMPONENTS_FILE]) {
      const code = await bundled(entry, false);
      expect(code).not.toContain("test-ee");
      expect(code).not.toContain(COMPONENT_MARK);
      expect(code).toContain("editionWebTab");
    }
  });
});
