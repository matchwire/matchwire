import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The shape of the build the wire tests depend on: `dist/scrub-hooks.js`
 * imports the scrubber by the name `./scrub.js`, and no shared chunk sits
 * between them — the loader hook in `src/testing/throwing-scrub-hooks.ts`
 * swaps that one URL, and a chunk's name is not known ahead of the build. Read
 * off the real dist: this package's `test` task names its own build in
 * `dependsOn` (turbo.json), so `turbo run test` builds it before this lane. A
 * lane started without turbo builds nothing, and the first assertion says so.
 *
 * Outside `src/` on purpose: the mutation sandbox (stryker.config.json) copies
 * `src/` and the configs and never holds a build, and no mutant in the listed
 * pure modules changes what this test reads.
 */
const DIST = fileURLToPath(new URL("./dist/", import.meta.url));

describe("the built scrub hooks", () => {
  it("import ./scrub.js by name, with no shared chunk in dist", () => {
    expect(
      existsSync(DIST),
      "dist/ is missing — run `pnpm --filter @matchwire/observability build`",
    ).toBe(true);
    const hooks = readFileSync(new URL("scrub-hooks.js", `file://${DIST}`), "utf8");

    expect(hooks).toMatch(/^import \{[^}]*\} from ["']\.\/scrub\.js["'];?$/m);
    expect(hooks).not.toMatch(/chunk-/);
    // The hooks the browser loads import no Node builtin: the server inits'
    // fetch-record hook, which does, is an entry of its own.
    expect(hooks.match(/^import /gm)).toHaveLength(1);
    expect(readFileSync(new URL("fetch-breadcrumb-scope.js", `file://${DIST}`), "utf8")).toMatch(
      /^import \{[^}]*\} from ["'](?:node:)?diagnostics_channel["'];?$/m,
    );
    expect(readdirSync(DIST).filter((name) => name.startsWith("chunk-"))).toEqual([]);
    // The scrubber stays the leaf it was: it imports nothing.
    expect(readFileSync(new URL("scrub.js", `file://${DIST}`), "utf8")).not.toMatch(/^import /m);
    // The preambles the harness names and the hooks one registers are built beside it.
    expect(readdirSync(`${DIST}testing`)).toEqual(
      expect.arrayContaining([
        "event-capture.js",
        "global-export.js",
        "local-names.js",
        "throwing-scrub.js",
        "throwing-scrub-hooks.js",
      ]),
    );
  });
});
