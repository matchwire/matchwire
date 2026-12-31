import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * What the servers load is the build. Its types are erased and it imports
 * nothing, so a server whose Sentry SDK instruments `node:http` as express
 * first requires it never has the module resolved earlier by this entry. This
 * package's `test` task builds first (turbo.json); a lane started without
 * turbo says so here. Outside `src/` for the reason `scrub-hooks-dist.test.ts`
 * gives: the mutation sandbox holds no build.
 */
describe("the built server-drain entry", () => {
  it("imports nothing", () => {
    const built = new URL("./dist/server-drain.js", import.meta.url);
    expect(
      existsSync(built),
      "dist/ is missing — run `pnpm --filter @matchwire/observability build`",
    ).toBe(true);
    const source = readFileSync(built, "utf8");
    expect(source).not.toMatch(/^import /m);
    expect(source).not.toMatch(/\b(?:require|import)\(/);
  });
});
