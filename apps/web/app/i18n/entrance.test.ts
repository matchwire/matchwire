import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { I18N_NAMESPACES, SUPPORTED_LOCALES } from "./config";
import {
  catalogTierFor,
  ENTRANCE_NAMESPACES,
  ENTRANCE_PATHS,
  isEntrancePath,
  isRestCatalogPath,
  REST_NAMESPACES,
  restCatalogHref,
} from "./entrance";
import { namespacesSpokenIn, walkNamespaces } from "./entrance-walk";
import {
  clientChainResources,
  entranceChainResources,
  restCatalogVersion,
  restChainResources,
} from "./resources.server";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Every `route("path", "file")` and `index("file")` in routes.ts, read with the parser. */
function declaredRoutes(): { path: string; file: string }[] {
  const file = join(APP_DIR, "routes.ts");
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const routes: { path: string; file: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "route") {
      const [path, module] = node.arguments;
      const isLiteralRoute =
        path !== undefined &&
        module !== undefined &&
        ts.isStringLiteralLike(path) &&
        ts.isStringLiteralLike(module);
      if (isLiteralRoute) {
        routes.push({ path: `/${path.text}`, file: module.text });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return routes;
}

/**
 * Residents of the root that declare namespaces outside the entrance and never speak them on an
 * entrance page: the undo sender reports a refusal only after a decision card sent an undo, and a
 * card is drawn only outside the entrance — by then the catalog is whole. One entry per file: the
 * namespaces it is excused for, and the only modules that may import it. An entrance component that
 * imports one of these files to draw with it is not excused, and fails below; so does an entry the
 * walk no longer reaches, or an excuse the file no longer needs.
 */
const RESIDENT_SPEAKERS: Record<
  string,
  { excused: readonly string[]; importedBy: readonly string[] }
> = {
  "components/decision-undo-sender.tsx": {
    excused: ["decisions", "staffDecisions"],
    importedBy: ["root.tsx"],
  },
  "components/decision-refusal-text.ts": {
    excused: ["decisions", "staffDecisions", "messages", "pipeline"],
    importedBy: ["components/decision-undo-sender.tsx"],
  },
  "components/intent-labels.ts": {
    // `pipeline` for the one sentence it shares with the pipeline: a job that takes no new selection.
    excused: ["intent", "pipeline"],
    importedBy: ["components/decision-refusal-text.ts"],
  },
};

/** The namespaces the walked sources speak, the residents' excused ones left out. */
function derivedNamespaces(walked: ReturnType<typeof walkNamespaces>): string[] {
  const derived = new Set<string>(
    walked.uses
      .filter((use) => {
        const relativeFile = use.file.slice(APP_DIR.length + 1);
        const excused = RESIDENT_SPEAKERS[relativeFile]?.excused ?? [];
        return !excused.includes(use.namespace);
      })
      .map((use) => use.namespace),
  );
  return [...derived].sort();
}

/** Who imports each excused resident, beyond the importers it declares. */
function uninvitedImporters(walked: ReturnType<typeof walkNamespaces>): string[] {
  const uninvited: string[] = [];
  for (const [file, { importedBy }] of Object.entries(RESIDENT_SPEAKERS)) {
    for (const importer of walked.importers.get(join(APP_DIR, file)) ?? []) {
      const name = importer.slice(APP_DIR.length + 1);
      if (!importedBy.includes(name)) uninvited.push(`${name} imports ${file}`);
    }
  }
  return uninvited.sort();
}

function entranceEntries(): string[] {
  const routes = declaredRoutes();
  return [
    "root.tsx",
    ...ENTRANCE_PATHS.map((path) => {
      const match = routes.find((route) => route.path === path);
      if (match === undefined) throw new Error(`${path} is not a route`);
      return match.file;
    }),
  ];
}

describe("the entrance registry", () => {
  it("names six exact paths, each a route in routes.ts", () => {
    const paths = declaredRoutes().map((route) => route.path);
    expect(ENTRANCE_PATHS).toHaveLength(6);
    for (const path of ENTRANCE_PATHS) expect(paths, path).toContain(path);
    for (const entry of entranceEntries())
      expect(existsSync(join(APP_DIR, entry)), entry).toBe(true);
  });

  it("matches the exact path, with or without a trailing slash, and nothing under or beside it", () => {
    for (const path of ENTRANCE_PATHS) {
      expect(isEntrancePath(path)).toBe(true);
      expect(isEntrancePath(`${path}/`)).toBe(true);
      expect(isEntrancePath(`${path}/more`)).toBe(false);
      expect(isEntrancePath(`${path}x`)).toBe(false);
      expect(isEntrancePath(path.toUpperCase())).toBe(false);
      expect(catalogTierFor(path)).toBe("entrance");
    }
    for (const path of ["/", "", "/org", "/signout", "/org/signout", "/search", "//signin"]) {
      expect(isEntrancePath(path), path).toBe(false);
      expect(catalogTierFor(path)).toBe("full");
    }
  });

  it("splits the namespaces in two with nothing lost and nothing twice", () => {
    expect([...ENTRANCE_NAMESPACES, ...REST_NAMESPACES].sort()).toEqual(
      [...I18N_NAMESPACES].sort(),
    );
    expect(REST_NAMESPACES).toHaveLength(I18N_NAMESPACES.length - ENTRANCE_NAMESPACES.length);
  });
});

describe("the entrance namespaces are what the entrance sources speak", () => {
  const walked = walkNamespaces({
    appDir: APP_DIR,
    entries: entranceEntries(),
    namespaces: I18N_NAMESPACES,
  });
  const relative = (file: string) => file.slice(APP_DIR.length + 1);

  it("the declared set equals the set derived from the sources", () => {
    expect(derivedNamespaces(walked)).toEqual([...ENTRANCE_NAMESPACES].sort());
  });

  it("every excused resident is reached, speaks exactly what it is excused for, and is imported only by its declared importers", () => {
    const reached = walked.files.map(relative);
    for (const [file, { excused, importedBy }] of Object.entries(RESIDENT_SPEAKERS)) {
      expect(reached, file).toContain(file);
      const outside = new Set(
        walked.uses
          .filter((use) => relative(use.file) === file)
          .map((use) => use.namespace)
          .filter((namespace) => !(ENTRANCE_NAMESPACES as readonly string[]).includes(namespace)),
      );
      expect([...outside].sort(), file).toEqual([...excused].sort());
      expect((walked.importers.get(join(APP_DIR, file)) ?? []).map(relative).sort(), file).toEqual(
        [...importedBy].sort(),
      );
    }
    expect(uninvitedImporters(walked)).toEqual([]);
  });

  it("an entrance route that imports an excused resident to draw with it is caught", () => {
    const signin = join(APP_DIR, "routes/signin.tsx");
    const withPlant = walkNamespaces({
      appDir: APP_DIR,
      entries: entranceEntries(),
      namespaces: I18N_NAMESPACES,
      read: (file) =>
        file === signin
          ? `import { mobilityLabel } from "../components/intent-labels";\n${readFileSync(file, "utf8")}\nexport const planted = mobilityLabel;\n`
          : readFileSync(file, "utf8"),
    });
    expect(uninvitedImporters(withPlant)).toEqual([
      "routes/signin.tsx imports components/intent-labels.ts",
    ]);
  });

  it("walks the root, the six routes and what they import — never a server module", () => {
    const reached = walked.files.map(relative);
    for (const entry of entranceEntries()) expect(reached).toContain(entry);
    expect(reached).toContain("components/shell/locale-switcher.tsx");
    expect(reached.filter((file) => /\.server\.tsx?$/.test(file))).toEqual([]);
    expect(reached.length).toBeGreaterThan(30);
  });

  it.each([
    ['export function Planted() { return useTranslation("home").t("title"); }', "home"],
    [
      'export const planted = (t: (key: string) => string, on: boolean) => t(on ? "notifications:a" : "notifications:b");',
      "notifications",
    ],
    [
      'export const planted = (t: (key: string, options: object) => string) => t("title", { ns: "engagements" });',
      "engagements",
    ],
    ['export const Planted = () => <Trans i18nKey="reports:title" />;', "reports"],
    ['export const KEYS = { title: "company:title" };', "company"],
    [
      "export const planted = (t: (key: string) => string, key: string) => t(`jobs:${key}`);",
      "jobs",
    ],
  ])("a namespace planted in an entrance component as %s is derived", (plant, namespace) => {
    const planted = join(APP_DIR, "components/shell/locale-switcher.tsx");
    const withPlant = walkNamespaces({
      appDir: APP_DIR,
      entries: entranceEntries(),
      namespaces: I18N_NAMESPACES,
      read: (file) =>
        file === planted ? `${readFileSync(file, "utf8")}\n${plant}\n` : readFileSync(file, "utf8"),
    });
    expect(derivedNamespaces(withPlant)).toEqual([...ENTRANCE_NAMESPACES, namespace].sort());
  });

  it.each([
    ['useTranslation("home")', ["home"]],
    ['useTranslation(["auth", "notifications"])', ["auth", "notifications"]],
    ["useTranslation()", ["common"]],
    ['withTranslation("engagements")(Component)', ["engagements"]],
    ['import { useTranslation as useT } from "react-i18next"; useT("home")', ["home"]],
    ['i18n.getFixedT("ja", "search")', ["search"]],
    ['getFixedT(null, ["auth", "home"])', ["auth", "home"]],
    ['t("search:job.title")', ["search"]],
    ['t("search:job.title", { count: 1 })', ["search"]],
    ['i18n.t("engagements:line")', ["engagements"]],
    ['t(open ? "home:a" : "notifications:b")', ["home", "notifications"]],
    ['t("title", { ns: "home" })', ["home"]],
    ['t("title", { ns: ["home", "engagements"] })', ["home", "engagements"]],
    ['<Trans i18nKey="notifications:title" />', ["notifications"]],
    ['<Trans i18nKey="title" ns="notifications" />', ["notifications"]],
    ['<Trans i18nKey="title" ns={"notifications"} />', ["notifications"]],
    ['const KEYS = { a: "home:title" }; t(KEYS.a)', ["home"]],
    ["t(`home:row.${kind}`)", ["home"]],
    ["t(`home:${key}`)", ["home"]],
    ['t("home:" + key)', ["home"]],
    ['useTranslation("home" as const)', ["home"]],
    ['useTranslation(("home"))', ["home"]],
    ['useTranslation(staff ? "home" : "engagements")', ["home", "engagements"]],
    ['t("title", { ns: staff ? "home" : "engagements" })', ["home", "engagements"]],
    ['useTranslation(undefined, { keyPrefix: "a" })', []],
    ['init({ defaultNS: "common", ns: [...ALL] })', []],
    ["t(`home:title`)", ["home"]],
    ['t("title")', []],
    ['fetch("https://example.com")', []],
    ['t("unknown:key")', []],
    ['const time = "common: not a key";', []],
    ['notAHook("home")', []],
  ])("reads %s as %j", (code, expected) => {
    const { uses } = namespacesSpokenIn("probe.tsx", code, I18N_NAMESPACES);
    expect(uses.map((use) => use.namespace)).toEqual(expected);
  });

  it.each([
    'const NS = "home"; useTranslation(NS)',
    "useTranslation(namespaceFor(realm))",
    "useTranslation([...ALL])",
    'const NS = "home"; t("title", { ns: NS })',
    'const ns = "home"; t("title", { ns })',
    '<Trans i18nKey="title" ns={NS} />',
    'i18n.getFixedT("ja", NS)',
  ])("refuses %s: a namespace that is not a literal cannot be read", (code) => {
    expect(() => namespacesSpokenIn("probe.tsx", code, I18N_NAMESPACES)).toThrow(
      /probe\.tsx:1: the namespace given to .* is not a literal/,
    );
  });

  it.each([
    ['import { a } from "./a";', ["./a"]],
    ['import a from "./a";', ["./a"]],
    ['import "./a.css";', ["./a.css"]],
    ['import { type A, b } from "./a";', ["./a"]],
    ['export { a } from "./a";', ["./a"]],
    ['export * from "./a";', ["./a"]],
    ['const lazy = () => import("./a");', ["./a"]],
    ['import type { A } from "./a";', []],
    ['import { type A } from "./a";', []],
    ['export type { A } from "./a";', []],
  ])("follows %s as %j", (code, expected) => {
    expect(namespacesSpokenIn("probe.tsx", code, I18N_NAMESPACES).imports).toEqual(expected);
  });
});

describe("what each tier carries", () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

  it.each(SUPPORTED_LOCALES)(
    "%s: entrance and rest together are the whole chain, value for value",
    (locale) => {
      const whole = clientChainResources(locale);
      const entrance = entranceChainResources(locale);
      const rest = restChainResources(locale);
      expect(Object.keys(entrance)).toEqual(Object.keys(whole));
      expect(Object.keys(rest)).toEqual(Object.keys(whole));
      for (const chainLocale of Object.keys(whole) as (keyof typeof whole)[]) {
        expect(Object.keys(entrance[chainLocale] ?? {}).sort()).toEqual(
          [...ENTRANCE_NAMESPACES].sort(),
        );
        expect(Object.keys(rest[chainLocale] ?? {}).sort()).toEqual([...REST_NAMESPACES].sort());
        expect({ ...entrance[chainLocale], ...rest[chainLocale] }).toEqual(whole[chainLocale]);
      }
    },
  );

  it("the ja entrance catalog is at most 100,000 bytes and a quarter of the whole", () => {
    const entrance = bytes(entranceChainResources("ja"));
    const whole = bytes(clientChainResources("ja"));
    expect(entrance).toBeLessThanOrEqual(100_000);
    expect(entrance / whole).toBeLessThanOrEqual(0.25);
  });

  it.each(SUPPORTED_LOCALES)(
    "%s: every locale's entrance is a quarter of its whole or less",
    (locale) => {
      expect(
        bytes(entranceChainResources(locale)) / bytes(clientChainResources(locale)),
      ).toBeLessThanOrEqual(0.25);
    },
  );

  it("names the rest by its content: stable per locale, different across locales, 16 hex digits", () => {
    const versions = SUPPORTED_LOCALES.map((locale) => restCatalogVersion(locale));
    for (const version of versions) expect(version).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(versions).size).toBe(SUPPORTED_LOCALES.length);
    expect(restCatalogVersion("ja")).toBe(versions[SUPPORTED_LOCALES.indexOf("ja")]);
  });

  it.each(SUPPORTED_LOCALES)(
    "%s: the address the loader names is the one shape the indexing policy lets cache",
    (locale) => {
      expect(isRestCatalogPath(restCatalogHref(locale, restCatalogVersion(locale)))).toBe(true);
    },
  );
});
