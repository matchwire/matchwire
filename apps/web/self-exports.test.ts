import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  resolveSelfExport,
  SELF_EXPORTS_PLUGIN,
  SELF_EXPORTS_PREFIX,
  selfExportsPlugin,
} from "./self-exports";

/**
 * The plugin answers this package's own name from `package.json#exports`
 * through Node's self-reference: an entrance resolves to the source
 * file its entry names, a subpath `exports` does not declare is refused by
 * Node, and an id outside the package is left to the resolvers after it.
 */

const webRoot = dirname(fileURLToPath(import.meta.url));
const manifest = (await import("./package.json", { with: { type: "json" } })).default as {
  exports: Record<string, string | { types: string; default: string }>;
};

/** The `default` target of an entry, in either form `exports` writes. */
function defaultOf(entry: string): string {
  const target = manifest.exports[entry];
  if (target === undefined) throw new Error(`${entry} is not an entry`);
  return typeof target === "string" ? target : target.default;
}

describe("self-exports.ts resolves this package's own name through exports", () => {
  it("an entrance resolves to the source its entry names", () => {
    expect(resolveSelfExport("@matchwire/web/components/ui/button")).toBe(
      join(webRoot, "app/components/ui/button.tsx"),
    );
    expect(resolveSelfExport("@matchwire/web/components/ui/cn")).toBe(
      join(webRoot, "app/components/ui/cn.ts"),
    );
    expect(resolveSelfExport("@matchwire/web/edition-web-routes")).toBe(
      join(webRoot, "edition-web-routes.ts"),
    );
    // The one pattern entry: a catalog file, by the path under app/locales.
    expect(resolveSelfExport("@matchwire/web/locales/ja/intent.json")).toBe(
      join(webRoot, "app/locales/ja/intent.json"),
    );
  });

  it("every entry of exports resolves to an existing file, the default it names", () => {
    const entries = Object.keys(manifest.exports);
    // Not vacuous: the TypeScript entrances, the pattern and the manifest.
    expect(entries.length).toBeGreaterThan(50);
    for (const entry of entries) {
      const target = defaultOf(entry);
      if (entry.includes("*")) continue;
      const resolved = resolveSelfExport(`@matchwire/web${entry.slice(1)}`);
      expect(resolved, entry).toBe(join(webRoot, target));
      expect(existsSync(resolved as string), entry).toBe(true);
    }
  });

  it("a subpath exports does not declare is refused by Node, by its own code", () => {
    for (const id of [
      "@matchwire/web/app/lib/x",
      "@matchwire/web/lib/x",
      "@matchwire/web/routes",
      "@matchwire/web/components/ui/button.test",
      "@matchwire/web/app/components/ui/button",
    ]) {
      let code: unknown;
      try {
        resolveSelfExport(id);
      } catch (error) {
        code = (error as { code?: unknown }).code;
      }
      expect(code, id).toBe("ERR_PACKAGE_PATH_NOT_EXPORTED");
    }
  });

  it("an id outside the package is left alone", () => {
    expect(resolveSelfExport("react")).toBeNull();
    expect(resolveSelfExport("./self-exports")).toBeNull();
    expect(resolveSelfExport("@matchwire/web")).toBeNull();
    expect(resolveSelfExport("@matchwire/webb/x")).toBeNull();
    expect(resolveSelfExport("@matchwire/db")).toBeNull();
  });

  it("the plugin carries the name the config test pins, runs ahead of Vite's resolver and answers resolveId the same way", () => {
    const plugin = selfExportsPlugin();
    expect(plugin.name).toBe(SELF_EXPORTS_PLUGIN);
    expect(SELF_EXPORTS_PLUGIN).toBe("matchwire:self-exports");
    expect(SELF_EXPORTS_PREFIX).toBe("@matchwire/web/");
    expect(plugin.enforce).toBe("pre");
    const resolveId = plugin.resolveId;
    if (typeof resolveId !== "function") throw new Error("the plugin no longer resolves ids");
    expect(Reflect.apply(resolveId, undefined, ["@matchwire/web/components/ui/button"])).toBe(
      join(webRoot, "app/components/ui/button.tsx"),
    );
    expect(Reflect.apply(resolveId, undefined, ["react"])).toBeNull();
    expect(() => Reflect.apply(resolveId, undefined, ["@matchwire/web/routes"])).toThrow(
      /not defined by "exports"/,
    );
  });
});
