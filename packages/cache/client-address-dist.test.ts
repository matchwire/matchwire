import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const built = new URL("./dist/client-address.js", import.meta.url);

/**
 * What the web server loads is the build, before its Sentry SDK instruments
 * `node:http` (`apps/web/server.ts`). So this asks Node itself which of its
 * modules the built entry loads, the packages it imports included. This
 * package's `test` task builds first (turbo.json); a lane started without
 * turbo says so here.
 */
it("the built client-address entry loads no networking module of Node's", () => {
  expect(existsSync(built), "dist/ is missing — run `pnpm --filter @matchwire/cache build`").toBe(
    true,
  );
  expect(networkModulesLoadedBy(built.href)).toEqual([]);
  // The reading itself: a module that does load them is seen to.
  expect(networkModulesLoadedBy("node:http")).toContain("NativeModule http");
});

/**
 * No client of a store among them: the erasure guard leaves a file that imports
 * this entry alone (`CLIENTLESS_ENTRIES` in
 * `packages/db/src/non-db-erasure-coverage.ts`).
 */
it("the built client-address entry imports the two address packages and nothing else", () => {
  const specifiers = [
    ...readFileSync(built, "utf8").matchAll(/\b(?:from|import|require)\b[\s(]*["']([^"']+)["']/g),
  ];
  expect(specifiers.map((match) => match[1]).sort()).toEqual(["ipaddr.js", "proxy-addr"]);
});

function networkModulesLoadedBy(specifier: string): string[] {
  const script = `
    const before = new Set(process.moduleLoadList);
    await import(${JSON.stringify(specifier)});
    console.log(JSON.stringify(process.moduleLoadList.filter((name) => !before.has(name))));`;
  const { NODE_OPTIONS: _parent, ...env } = process.env;
  const printed = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env,
  });
  return (JSON.parse(printed) as string[]).filter((name) =>
    /^NativeModule (?:_?http|https|net|tls)/.test(name),
  );
}
