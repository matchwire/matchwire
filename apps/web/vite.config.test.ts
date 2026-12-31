import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile, type Plugin, type ResolvedConfig, type UserConfig } from "vite";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SUPPORTED_LOCALES } from "./app/i18n/config";
import { EDITION_WEB_CATALOGS_KEY } from "./edition-web-catalogs";
import {
  EDITION_WEB_FRAGMENT_FUNCTIONS_FILE,
  EDITION_WEB_FRAGMENT_TABLE_FILE,
  EDITION_WEB_FRAGMENTS_PLUGIN,
} from "./edition-web-fragments";
import {
  EDITION_WEB_NAV_FUNCTIONS_FILE,
  EDITION_WEB_NAV_PLUGIN,
  EDITION_WEB_NAV_TABLE_FILE,
} from "./edition-web-nav";
import {
  EDITION_WEB_TAB_COMPONENTS_FILE,
  EDITION_WEB_TAB_TABLE_FILE,
  EDITION_WEB_TABS_PLUGIN,
} from "./edition-web-tabs";
import { EDITION_WEB_BUILD_KEY } from "./edition-web-routes";
import { SELF_EXPORTS_PLUGIN } from "./self-exports";
import { markDebugId, SENTRY_DEBUG_ID_MARKS_PLUGIN } from "./sentry-debug-id-marks";
import {
  EDITION_WEB_APP_CSS_FILE,
  EDITION_WEB_STYLES_PLUGIN,
  editionWebStyleSourcesCss,
} from "./edition-web-styles";

/**
 * What the Vite config hands the build about the EE web module. Each case
 * re-evaluates the config module against stubbed variables: it reads the
 * Sentry environment when it is imported and the EE web module when it is
 * called.
 */

const FIXTURE_MODULE = fileURLToPath(
  new URL("./app/testing/edition-web-routes-fixture.mjs", import.meta.url),
);

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./app/testing/${name}`, import.meta.url));

/** What a config writes for the server's code alone, read back as the entries it was made from. */
function writtenCatalogs(config: UserConfig): unknown {
  const written = config.environments?.ssr?.define?.[EDITION_WEB_CATALOGS_KEY];
  return JSON.parse(JSON.parse(written as string) as string);
}

/** Every plugin a config carries, the ones a plugin function returned as a list included. */
function pluginsOf(config: UserConfig): Plugin[] {
  const found: Plugin[] = [];
  const visit = (option: unknown): void => {
    if (Array.isArray(option)) option.forEach(visit);
    else if (typeof option === "object" && option !== null && "name" in option) {
      found.push(option as Plugin);
    }
  };
  visit(config.plugins);
  return found;
}

/** The names of a config's plugins, in order. */
function pluginNames(config: UserConfig): string[] {
  return pluginsOf(config).map((plugin) => plugin.name);
}

async function buildConfig(env: Record<string, string | undefined>): Promise<UserConfig> {
  vi.resetModules();
  for (const [name, value] of Object.entries({
    MW_EE_WEB_MODULE: undefined,
    MW_TEST_EE_STYLE_SOURCE: undefined,
    RAILWAY_ENVIRONMENT_NAME: undefined,
    VITE_SENTRY_ENVIRONMENT: undefined,
    MW_SENTRY_SOURCEMAPS: undefined,
    SENTRY_AUTH_TOKEN: undefined,
    ...env,
  })) {
    vi.stubEnv(name, value);
  }
  const { default: config } = await import("./vite.config");
  if (typeof config !== "function") throw new Error("vite.config.ts no longer exports a function");
  return await config({ command: "build", mode: "production" });
}

// The config's dependency graph (about 1,300 modules under node_modules) is
// loaded here, in the collect phase, once for the process. `vi.resetModules()`
// drops only what vitest evaluated itself, so each case below still
// re-evaluates the config and no test body pays the first load (ADR-0178).
await import("./vite.config");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("vite.config.ts and the EE web module", () => {
  it("a build without MW_EE_WEB_MODULE carries no define at all", async () => {
    const config = await buildConfig({});
    expect(config).not.toHaveProperty("define");
    // Nor one for the server's code alone. Not vacuous: the server environment is configured.
    expect(config.environments?.ssr).toHaveProperty("build");
    expect(config.environments?.ssr).not.toHaveProperty("define");
  });

  it("a build without it keeps the Sentry environment override as its only define", async () => {
    const config = await buildConfig({ RAILWAY_ENVIRONMENT_NAME: "test-ee-pr-1" });
    expect(config.define).toStrictEqual({
      "import.meta.env.VITE_SENTRY_ENVIRONMENT": '"test-ee-pr-1"',
    });
    expect(config.environments?.ssr).not.toHaveProperty("define");
  });

  it("a build pointed at the fake module states its one route", async () => {
    const config = await buildConfig({ MW_EE_WEB_MODULE: FIXTURE_MODULE });
    expect(Object.keys(config.define ?? {})).toEqual([EDITION_WEB_BUILD_KEY]);
    const written = JSON.parse(config.define?.[EDITION_WEB_BUILD_KEY] as string) as string;
    expect(JSON.parse(written)).toStrictEqual({
      routes: [{ id: "test-ee-route", path: "test-ee-route" }],
    });
  });

  it("a build pointed at a module that cannot be imported has no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: `${FIXTURE_MODULE}.is-not-there` }),
    ).rejects.toThrow("MW_EE_WEB_MODULE is set but its module could not be imported");
  });
});

describe("vite.config.ts and the Sentry build plugin", () => {
  /** The Sentry plugins of a build under `env`. The plugin function answers with a promise, which Vite awaits. */
  async function sentryPlugins(env: Record<string, string | undefined>): Promise<string[]> {
    const config = await buildConfig(env);
    const options = await Promise.all((config.plugins ?? []).flat());
    return pluginNames({ plugins: options }).filter((name) => name.startsWith("sentry-"));
  }

  it("MW_SENTRY_SOURCEMAPS adds the plugin, and a Sentry token alone does not", async () => {
    expect(await sentryPlugins({})).toEqual([]);
    expect(await sentryPlugins({ SENTRY_AUTH_TOKEN: "test-not-a-token" })).toEqual([]);
    // The one that turns hidden source maps on is among them.
    expect(await sentryPlugins({ MW_SENTRY_SOURCEMAPS: "1" })).toContain(
      "sentry-react-router-update-source-map-setting",
    );
  });

  it("an empty MW_SENTRY_SOURCEMAPS, what the image's build passes without a DSN, adds nothing", async () => {
    expect(await sentryPlugins({ MW_SENTRY_SOURCEMAPS: "" })).toEqual([]);
  });

  /** Every plugin of a build under `env`, with the ones a promise answers. */
  async function allPlugins(env: Record<string, string | undefined>): Promise<Plugin[]> {
    const config = await buildConfig(env);
    return pluginsOf({ plugins: await Promise.all((config.plugins ?? []).flat()) });
  }

  it("the build that runs the plugin also marks each script and its map, and no other build does", async () => {
    const marksAndWriter = (plugins: Plugin[]) =>
      plugins
        .map(({ name }) => name)
        .filter((name) => name === SENTRY_DEBUG_ID_MARKS_PLUGIN || name === "sentry-vite-plugin");
    // In this order: both are `pre`, and the marking plugin's renderChunk must
    // run before the Sentry plugin derives an identifier from the chunk.
    const withSwitch = await allPlugins({ MW_SENTRY_SOURCEMAPS: "1" });
    expect(marksAndWriter(withSwitch)).toEqual([
      SENTRY_DEBUG_ID_MARKS_PLUGIN,
      "sentry-vite-plugin",
    ]);
    expect(withSwitch.filter(({ name }) => marksAndWriter([{ name }]).length > 0)).toEqual([
      expect.objectContaining({ enforce: "pre" }),
      expect.objectContaining({ enforce: "pre" }),
    ]);
    expect(marksAndWriter(await allPlugins({}))).toEqual([]);
    expect(marksAndWriter(await allPlugins({ MW_SENTRY_SOURCEMAPS: "" }))).toEqual([]);
  });

  /**
   * A chunk as the two plugins of a build with the switch leave it: the
   * marking plugin's renderChunk, then the installed Sentry plugin's.
   */
  async function rendered(code: string, name: string, moduleIds: string[]): Promise<string> {
    const plugins = await allPlugins({ MW_SENTRY_SOURCEMAPS: "1" });
    let written = code;
    for (const pluginName of [SENTRY_DEBUG_ID_MARKS_PLUGIN, "sentry-vite-plugin"]) {
      const { renderChunk } = plugins.find((plugin) => plugin.name === pluginName) ?? {};
      if (typeof renderChunk !== "function") {
        throw new Error(`${pluginName} no longer writes into chunks with a renderChunk hook`);
      }
      const result: unknown = Reflect.apply(renderChunk, { environment: { name: "client" } }, [
        written,
        { fileName: `assets/${name}.js`, facadeModuleId: null, name, moduleIds },
        {},
        undefined,
      ]);
      const next = (result as { code?: unknown } | null)?.code;
      if (typeof next !== "string") throw new Error(`${pluginName} wrote nothing into the chunk`);
      written = next;
    }
    return written;
  }

  it("the installed plugin, as this config sets it, writes a debug identifier that the marks are made from", async () => {
    const code = "export const answer = 42;\n";
    const written = await rendered(code, "sample", ["/app/sample.ts"]);
    expect(written).toContain(code);

    // The marks come from what the plugin wrote, and name the identifier that
    // the browser will report for this script.
    const marks = markDebugId(written, JSON.stringify({ version: 3, mappings: "" }));
    if (!marks.marked) throw new Error(`no marks: ${marks.reason}`);
    expect(written).toMatch(new RegExp(`_sentryDebugIds\\[\\w+\\]="${marks.debugId}"`));
    expect(marks.script).toBe(`${written}//# debugId=${marks.debugId}\n`);
    expect(JSON.parse(marks.map)).toEqual({ version: 3, mappings: "", debug_id: marks.debugId });
  });

  it("two chunks with the same code state two identifiers, and one chunk states the same one twice", async () => {
    const code = "export const answer = 42;\n";
    const identifier = async (name: string, moduleIds: string[]) => {
      const marks = markDebugId(await rendered(code, name, moduleIds), "{}");
      if (!marks.marked) throw new Error(`no marks: ${marks.reason}`);
      return marks.debugId;
    };
    const first = await identifier("signin-client-action", ["/app/routes/signin.tsx"]);
    expect(await identifier("signin-client-action", ["/app/routes/signin.tsx"])).toBe(first);
    expect(await identifier("signout-client-action", ["/app/routes/signin.tsx"])).not.toBe(first);
    expect(await identifier("signin-client-action", ["/app/routes/signout.tsx"])).not.toBe(first);
  });

  /**
   * The Sentry packages in the notices file of a build under `env`, as the
   * config's own notices plugin writes it for a client build that rendered no
   * module: the header line of each section, read from the installed tree.
   */
  async function sentryNotices(env: Record<string, string | undefined>): Promise<string[]> {
    const plugin = pluginsOf(await buildConfig(env)).find(
      ({ name }) => name === "matchwire:third-party-notices",
    );
    const { configResolved, generateBundle } = plugin ?? {};
    if (typeof configResolved !== "function" || typeof generateBundle !== "function") {
      throw new Error("the config no longer carries the notices plugin with its two hooks");
    }
    const root = fileURLToPath(new URL(".", import.meta.url));
    Reflect.apply(configResolved, undefined, [{ root } as ResolvedConfig]);
    const sources: string[] = [];
    const context = {
      environment: { name: "client" },
      emitFile: (file: { source?: unknown }) => sources.push(String(file.source)),
    };
    Reflect.apply(generateBundle, context, [{}, {}, false]);
    expect(sources).toHaveLength(1);
    // Not vacuous: the same read finds the package the app's stylesheet imports.
    expect(sources[0]).toMatch(/^tailwindcss \d/m);
    return (sources[0] ?? "").match(/^@sentry\/\S+(?= \d)/gm) ?? [];
  }

  it("the build that runs the plugin names the package whose code the plugin writes into the chunks, and no other build does", async () => {
    expect(await sentryNotices({ MW_SENTRY_SOURCEMAPS: "1" })).toEqual([
      "@sentry/bundler-plugin-core",
    ]);
    expect(await sentryNotices({})).toEqual([]);
    expect(await sentryNotices({ MW_SENTRY_SOURCEMAPS: "" })).toEqual([]);
  });
});

describe("vite.config.ts answers this package's own name ahead of React Router", () => {
  it("every build carries the self-exports plugin, before each of React Router's plugins", async () => {
    for (const env of [{}, { MW_EE_WEB_MODULE: FIXTURE_MODULE }]) {
      const names = pluginNames(await buildConfig(env));
      const reactRouter = names.filter((name) => name.startsWith("react-router"));
      // Not vacuous: React Router's plugins are there, and the self-exports plugin is before every one of them.
      expect(reactRouter.length).toBeGreaterThan(0);
      expect(names.indexOf(SELF_EXPORTS_PLUGIN)).toBeGreaterThanOrEqual(0);
      for (const name of reactRouter) {
        expect(names.indexOf(SELF_EXPORTS_PLUGIN)).toBeLessThan(names.indexOf(name));
      }
      expect(names.filter((name) => name === SELF_EXPORTS_PLUGIN)).toHaveLength(1);
    }
  });
});

describe("vite.config.ts and the dev server's reload of the route table", () => {
  it("does not count app/routes.ts among its own dependencies", async () => {
    // Vite restarts a dev server whole when a dependency of its config
    // changes. The route table is React Router's to reload, so the config
    // reaches it by path at run time and never by an import of its own.
    for (const name of [
      "MW_EE_WEB_MODULE",
      "RAILWAY_ENVIRONMENT_NAME",
      "MW_SENTRY_SOURCEMAPS",
      "SENTRY_AUTH_TOKEN",
    ]) {
      vi.stubEnv(name, undefined);
    }
    const loaded = await loadConfigFromFile(
      { command: "build", mode: "production" },
      fileURLToPath(new URL("./vite.config.ts", import.meta.url)),
    );
    const dependencies = (loaded?.dependencies ?? []).map((file) => file.replaceAll("\\", "/"));
    // Not vacuous: the files the config does import are listed.
    expect(dependencies.some((file) => file.endsWith("edition-web-routes.ts"))).toBe(true);
    expect(dependencies.some((file) => file.endsWith("edition-web-catalogs.ts"))).toBe(true);
    expect(dependencies.some((file) => file.endsWith("edition-web-fragments.ts"))).toBe(true);
    expect(dependencies.some((file) => file.endsWith("edition-web-nav.ts"))).toBe(true);
    expect(dependencies.some((file) => file.endsWith("edition-web-styles.ts"))).toBe(true);
    expect(dependencies.filter((file) => file.endsWith("app/routes.ts"))).toEqual([]);
    // Nor the file it evaluates in the route table's place, nor what that file imports.
    expect(dependencies.filter((file) => file.endsWith("app/edition-web-module.ts"))).toEqual([]);
    expect(dependencies.filter((file) => file.endsWith("app/i18n/config.ts"))).toEqual([]);
    expect(dependencies.filter((file) => file.includes("/app/"))).toEqual([]);
  });
});

describe("vite.config.ts writes the EE web module's catalogs for the server's code alone", () => {
  it("a build pointed at the module with two namespaces writes both, in every language", async () => {
    const config = await buildConfig({
      MW_EE_WEB_MODULE: fixture("edition-web-catalogs-fixture.mjs"),
    });
    expect(Object.keys(config.environments?.ssr?.define ?? {})).toEqual([EDITION_WEB_CATALOGS_KEY]);
    const locales = (word: string) =>
      Object.fromEntries(
        SUPPORTED_LOCALES.map((locale) => [locale, { word: `${word} (${locale})` }]),
      );
    expect(writtenCatalogs(config)).toStrictEqual([
      { namespace: "testEeCatalog", locales: locales("test-ee word") },
      { namespace: "testEeEntrance", tier: "entrance", locales: locales("test-ee entrance word") },
    ]);
    // What every environment's code is given holds the fact about the routes and no copy.
    expect(Object.keys(config.define ?? {})).toEqual([EDITION_WEB_BUILD_KEY]);
    expect(JSON.stringify(config.define)).not.toContain("testEe");
    expect(JSON.stringify(config.define)).not.toContain("test-ee");
  });

  it("a build pointed at a module that adds no namespace writes the empty list", async () => {
    const config = await buildConfig({ MW_EE_WEB_MODULE: FIXTURE_MODULE });
    expect(writtenCatalogs(config)).toStrictEqual([]);
  });

  it("a bundle with a namespace the core has leaves no config, and so nothing written", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-catalogs-on-core-name-fixture.mjs") }),
    ).rejects.toThrow('a namespace the core catalog already has (item 0, "common")');
  });

  it("a module without `catalogs` leaves no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-without-catalogs-fixture.mjs") }),
    ).rejects.toThrow("MW_EE_WEB_MODULE names a module whose `catalogs` is not an array");
  });
});

describe("vite.config.ts puts the EE web module's fragments into the build with a plugin", () => {
  it("a build without MW_EE_WEB_MODULE carries no fragment plugin, and the plugins it had", async () => {
    const names = pluginNames(await buildConfig({}));
    expect(names).not.toContain(EDITION_WEB_FRAGMENTS_PLUGIN);
    // Not vacuous: the config's other plugins are found by the same walk.
    expect(names).toContain("matchwire:payload-graph");
    expect(names).toContain("matchwire:third-party-notices");
    expect(names.length).toBeGreaterThan(3);
  });

  it("a build pointed at a module that adds no fragment carries the same plugins as one without", async () => {
    const without = pluginNames(await buildConfig({}));
    const names = pluginNames(await buildConfig({ MW_EE_WEB_MODULE: FIXTURE_MODULE }));
    expect(names).not.toContain(EDITION_WEB_FRAGMENTS_PLUGIN);
    expect(names).toEqual(without);
  });

  it("a build pointed at the module with one fragment carries the plugin, and it answers the component table with that fragment", async () => {
    const config = await buildConfig({
      MW_EE_WEB_MODULE: fixture("edition-web-fragments-fixture.mjs"),
    });
    const plugins = pluginsOf(config).filter(({ name }) => name === EDITION_WEB_FRAGMENTS_PLUGIN);
    expect(plugins).toHaveLength(1);
    // Every other plugin is the one a build without the module has, in the same order.
    const without = pluginNames(await buildConfig({}));
    expect(pluginNames(config).filter((name) => name !== EDITION_WEB_FRAGMENTS_PLUGIN)).toEqual(
      without,
    );
    const load = plugins[0]?.load;
    if (typeof load !== "function") throw new Error("the plugin no longer has a load function");
    const answer: unknown = Reflect.apply(load, undefined, [EDITION_WEB_FRAGMENT_TABLE_FILE]);
    expect(answer).toContain(
      `import file0 from ${JSON.stringify(fixture("edition-web-fragment-fixture.tsx"))};`,
    );
    expect(answer).toContain('"styleguide.sections": file0');
    // The module's one fragment neither loads nor answers a sentence: the function tables have no row.
    expect(Reflect.apply(load, undefined, [EDITION_WEB_FRAGMENT_FUNCTIONS_FILE])).toBe(
      "export const editionWebFragmentLoads = {\n};\nexport const editionWebFragmentTexts = {\n};\n",
    );
  });

  it("a module without `fragments` leaves no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-without-fragments-fixture.mjs") }),
    ).rejects.toThrow("MW_EE_WEB_MODULE names a module whose `fragments` is not an array");
  });

  it("a bundle with a fragment for a point the app does not declare leaves no config", async () => {
    await expect(
      buildConfig({
        MW_EE_WEB_MODULE: fixture("edition-web-fragments-on-undeclared-point-fixture.mjs"),
      }),
    ).rejects.toThrow('a point the app does not declare (item 0, "test-ee.fragment")');
  });
});

describe("vite.config.ts puts the EE web module's navigation items into the build with a plugin", () => {
  /** The plugin's `load` answer for a table file, from a config pointed at `module`. */
  async function tablesOf(module: string): Promise<{ table: unknown; functions: unknown }> {
    const config = await buildConfig({ MW_EE_WEB_MODULE: module });
    const plugins = pluginsOf(config).filter(({ name }) => name === EDITION_WEB_NAV_PLUGIN);
    expect(plugins).toHaveLength(1);
    const load = plugins[0]?.load;
    if (typeof load !== "function") throw new Error("the plugin no longer has a load function");
    return {
      table: Reflect.apply(load, undefined, [EDITION_WEB_NAV_TABLE_FILE]),
      functions: Reflect.apply(load, undefined, [EDITION_WEB_NAV_FUNCTIONS_FILE]),
    };
  }

  it("a build without MW_EE_WEB_MODULE carries no navigation plugin, and the plugins it had", async () => {
    const names = pluginNames(await buildConfig({}));
    expect(names).not.toContain(EDITION_WEB_NAV_PLUGIN);
    // Not vacuous: the config's other plugins are found by the same walk.
    expect(names).toContain("matchwire:payload-graph");
  });

  it("a build pointed at the module with one item answers the two tables with that item, its path and its `visible` file", async () => {
    const { table, functions } = await tablesOf(fixture("edition-web-nav-fixture.mjs"));
    expect(table).toBe(
      "export const editionWebNavItems = [\n" +
        '  {"seat":"org-settings.nav","route":"test-ee-nav","to":"/org/test-ee-nav","label":"testEeCatalog:word","testId":"org-nav-test-ee"},\n' +
        "];\n",
    );
    expect(functions).toBe(
      `import file0 from ${JSON.stringify(fixture("edition-web-nav-visible-fixture.server.ts"))};\n` +
        'export const editionWebNavVisibility = {\n  "test-ee-nav": file0,\n};\n',
    );
    // Beside the fragment plugin's absence: the module adds no fragment.
    const config = await buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-nav-fixture.mjs") });
    expect(pluginNames(config)).not.toContain(EDITION_WEB_FRAGMENTS_PLUGIN);
  });

  it("a module without `navItems` leaves no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-without-nav-items-fixture.mjs") }),
    ).rejects.toThrow("MW_EE_WEB_MODULE names a module whose `navItems` is not an array");
  });

  it("a bundle with an item for a seat the app does not declare leaves no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-nav-on-undeclared-seat-fixture.mjs") }),
    ).rejects.toThrow(
      'a seat the app does not declare (item 0, "test-ee-nav": "test-ee.nav") — an item goes to one of the app\'s seats: org-settings.nav.',
    );
  });
});

describe("vite.config.ts adds the EE web module's style sources to the Tailwind walk with a plugin", () => {
  /**
   * The directory the fake module names: made under a parent this file owns,
   * outside the app, because a directory of the app is refused and the app
   * commits none outside itself.
   */
  const parent = mkdtempSync(join(tmpdir(), "mw-vite-config-styles-"));
  afterAll(() => rmSync(parent, { recursive: true, force: true }));
  writeFileSync(join(parent, "marked.tsx"), "export const marked = <p>marked</p>;\n");
  const STYLES_MODULE = fixture("edition-web-styles-fixture.mjs");

  it("a build without MW_EE_WEB_MODULE carries no styles plugin, and the plugins it had", async () => {
    const names = pluginNames(await buildConfig({}));
    expect(names).not.toContain(EDITION_WEB_STYLES_PLUGIN);
    // Not vacuous: the config's other plugins are found by the same walk.
    expect(names).toContain("matchwire:payload-graph");
  });

  it("a build pointed at the module with one directory carries the plugin ahead of Tailwind's, and it appends that directory to app/app.css", async () => {
    const config = await buildConfig({
      MW_EE_WEB_MODULE: STYLES_MODULE,
      MW_TEST_EE_STYLE_SOURCE: parent,
    });
    const names = pluginNames(config);
    const tailwind = names.filter((name) => name.startsWith("@tailwindcss/vite:"));
    // Not vacuous: Tailwind's plugins are there, and the styles plugin is before every one of them.
    expect(tailwind.length).toBeGreaterThan(0);
    expect(names.indexOf(EDITION_WEB_STYLES_PLUGIN)).toBeGreaterThanOrEqual(0);
    for (const name of tailwind) {
      expect(names.indexOf(EDITION_WEB_STYLES_PLUGIN)).toBeLessThan(names.indexOf(name));
    }
    // Every other plugin is the one a build without the module has, in the same order.
    const without = pluginNames(await buildConfig({}));
    expect(names.filter((name) => name !== EDITION_WEB_STYLES_PLUGIN)).toEqual(without);
    const [plugin] = pluginsOf(config).filter(({ name }) => name === EDITION_WEB_STYLES_PLUGIN);
    const transform = plugin?.transform;
    if (typeof transform !== "function") throw new Error("the plugin no longer transforms");
    const css = '@import "tailwindcss";\n';
    expect(Reflect.apply(transform, undefined, [css, EDITION_WEB_APP_CSS_FILE])).toStrictEqual({
      code: `${css}\n${editionWebStyleSourcesCss([parent])}`,
      map: null,
    });
    expect(editionWebStyleSourcesCss([parent])).toBe(`@source ${JSON.stringify(parent)};\n`);
  });

  it("a module without `styleSources` leaves no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-without-style-sources-fixture.mjs") }),
    ).rejects.toThrow("MW_EE_WEB_MODULE names a module whose `styleSources` is not an array");
  });

  it("a bundle naming a directory of the app leaves no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: STYLES_MODULE, MW_TEST_EE_STYLE_SOURCE: fixture("") }),
    ).rejects.toThrow("carries a directory of this app (item 0");
  });
});

describe("vite.config.ts puts the EE web module's tabs into the build with a plugin", () => {
  it("a build without MW_EE_WEB_MODULE carries no tab plugin", async () => {
    const without = pluginNames(await buildConfig({}));
    expect(without).not.toContain(EDITION_WEB_TABS_PLUGIN);
  });

  it("a build pointed at the module with one tab answers the two tables with that tab and its component", async () => {
    const config = await buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-tabs-fixture.mjs") });
    const plugins = pluginsOf(config).filter(({ name }) => name === EDITION_WEB_TABS_PLUGIN);
    expect(plugins).toHaveLength(1);
    const load = plugins[0]?.load;
    if (typeof load !== "function") throw new Error("the plugin no longer has a load function");
    expect(Reflect.apply(load, undefined, [EDITION_WEB_TAB_TABLE_FILE])).toBe(
      "export const editionWebTabs = [\n" +
        '  {"seat":"staff-settings.tabs","tab":"test-ee","label":"testEeCatalog:word","testId":"settings-tab-test-ee"},\n' +
        "];\n",
    );
    expect(Reflect.apply(load, undefined, [EDITION_WEB_TAB_COMPONENTS_FILE])).toBe(
      `import file0 from ${JSON.stringify(fixture("edition-web-tab-fixture.tsx"))};\n` +
        'export const editionWebTabComponents = {\n  "staff-settings.tabs/test-ee": file0,\n};\n',
    );
  });

  it("a module without `tabs` leaves no config", async () => {
    await expect(
      buildConfig({ MW_EE_WEB_MODULE: fixture("edition-web-without-tabs-fixture.mjs") }),
    ).rejects.toThrow("MW_EE_WEB_MODULE names a module whose `tabs` is not an array");
  });
});

describe("vite.config.ts states the routes, the catalogs, the fragments, the items, the tabs and the style sources from one read of the module", () => {
  it("evaluates the module once per call, and all six come from that evaluation", async () => {
    // The module counts its evaluations in this process on globalThis under
    // this key, and names its route and its namespace after the count.
    const evaluations = Symbol.for("matchwire.testing.edition-web-counting-fixture.evaluations");
    Reflect.deleteProperty(globalThis, evaluations);
    const config = await buildConfig({
      MW_EE_WEB_MODULE: fixture("edition-web-counting-fixture.mjs"),
    });
    expect(Reflect.get(globalThis, evaluations)).toBe(1);
    const fact = JSON.parse(JSON.parse(config.define?.[EDITION_WEB_BUILD_KEY] as string) as string);
    expect(fact).toStrictEqual({
      routes: [
        { id: "test-ee-route", path: "test-ee-evaluation-1" },
        { id: "test-ee-nav", path: "org/test-ee-evaluation-1" },
      ],
    });
    expect(writtenCatalogs(config)).toMatchObject([{ namespace: "testEeEvaluation1" }]);
    // The fragments come from that evaluation too: the module's one fragment
    // names the fake component on its first evaluation, and another file on
    // any later one.
    const [plugin] = pluginsOf(config).filter(({ name }) => name === EDITION_WEB_FRAGMENTS_PLUGIN);
    const load = plugin?.load;
    if (typeof load !== "function") throw new Error("the config carries no fragment plugin");
    const table: unknown = Reflect.apply(load, undefined, [EDITION_WEB_FRAGMENT_TABLE_FILE]);
    expect(table).toContain(JSON.stringify(fixture("edition-web-fragment-fixture.tsx")));
    expect(table).not.toContain("edition-web-route-fixture");
    // And the navigation items: the item's path and label name the evaluation,
    // and are held against the routes and the catalogs of that same evaluation.
    const [navPlugin] = pluginsOf(config).filter(({ name }) => name === EDITION_WEB_NAV_PLUGIN);
    const navLoad = navPlugin?.load;
    if (typeof navLoad !== "function") throw new Error("the config carries no navigation plugin");
    const navTable: unknown = Reflect.apply(navLoad, undefined, [EDITION_WEB_NAV_TABLE_FILE]);
    expect(navTable).toContain('"to":"/org/test-ee-evaluation-1"');
    expect(navTable).toContain('"label":"testEeEvaluation1:word"');
    // And the style sources: the first evaluation adds no directory, and a
    // later one names a directory that does not exist, which is refused — so
    // a config that came back carries no styles plugin from the first.
    expect(pluginNames(config)).not.toContain(EDITION_WEB_STYLES_PLUGIN);
  });
});

describe("the files a build's configuration reads or answers are not the app's to import", () => {
  function filesUnder(directory: string): string[] {
    return readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `${entry.parentPath}/${entry.name}`);
  }

  // Read during collection so filesystem latency stays outside each test's timeout.
  const app = fileURLToPath(new URL("./app", import.meta.url));
  const sourceText = filesUnder(app)
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(file, "utf8") }));

  it("no module the app runs imports app/edition-web-module.ts", () => {
    const sources = sourceText.map(({ file }) => file);
    // Not vacuous: the walk reaches the app's sources, the file itself among them.
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.filter((file) => file.endsWith("/app/edition-web-module.ts"))).toHaveLength(1);
    const importers = sourceText
      .filter(({ text }) => /edition-web-module/.test(text.replace(/^\s*\/\/.*$/gm, "")))
      .map(({ file }) => file);
    expect(importers).toEqual([]);
  });

  it("each fragment and navigation table has exactly its readers, and nothing else the app runs imports it", () => {
    // The component table is read where a point is rendered, and the function
    // table where a loader loads one or server code asks a text point; the
    // navigation item table — data — where the rail renders its items and
    // where the shell's loader walks the seat's items, and its function table
    // only where that loader asks which items to show. A second importer of a
    // function table could be one the browser loads.
    const sources = sourceText.map(({ file }) => file);
    for (const [table, ...readers] of [
      ["edition-web-fragment-table", "components/fragment-point.tsx"],
      ["edition-web-fragment-functions.server", "edition-web-fragment.server.ts"],
      ["edition-web-nav-table", "components/org-labels.tsx", "edition-web-nav.server.ts"],
      ["edition-web-nav-functions.server", "edition-web-nav.server.ts"],
    ] as const) {
      // Not vacuous: the walk reaches the table itself.
      expect(sources.filter((file) => file.endsWith(`/app/${table}.ts`))).toHaveLength(1);
      // The whole text, comments included: a file that so much as names a
      // table is listed, so nothing a comment hides can import one.
      const naming = sourceText.filter(({ text }) => text.includes(table)).map(({ file }) => file);
      expect(naming.map((file) => file.slice(app.length + 1)).sort()).toEqual([...readers].sort());
    }
  });
});

describe("vite.config.ts states the fact from the read it has seen compose", () => {
  it("takes the entries of the one evaluation of routes.ts, not a read of its own", async () => {
    const module = fileURLToPath(
      new URL("./app/testing/edition-web-routes-shifting-fixture.mjs", import.meta.url),
    );
    // The module's entry answers `test-ee-read-<n>` on its n-th read in this
    // process, counted on globalThis under this key.
    const reads = Symbol.for("matchwire.testing.edition-web-routes-shifting-fixture.reads");
    Reflect.deleteProperty(globalThis, reads);
    const config = await buildConfig({ MW_EE_WEB_MODULE: module });
    const written = JSON.parse(config.define?.[EDITION_WEB_BUILD_KEY] as string) as string;
    // The evaluation that composed read the entry once; a fact from a second
    // read would say 2.
    expect(Reflect.get(globalThis, reads)).toBe(1);
    expect(JSON.parse(written)).toStrictEqual({
      routes: [{ id: "test-ee-route", path: "test-ee-read-1" }],
    });
  });
});

describe("vite.config.ts states the fact only from a bundle the route table accepts", () => {
  it("a bundle with a route on a core path has no config, and so no fact", async () => {
    const module = fileURLToPath(
      new URL("./app/testing/edition-web-routes-on-core-path-fixture.mjs", import.meta.url),
    );
    await expect(buildConfig({ MW_EE_WEB_MODULE: module })).rejects.toThrow(
      '"signin" meets the core route "signin"',
    );
  });
});
