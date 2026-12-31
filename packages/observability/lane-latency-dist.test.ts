import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The shape of the build a consumer of `@matchwire/observability/lane-latency`
 * or `@matchwire/observability/provider-failure` depends on: the entry
 * imports the OpenTelemetry API and nothing else — no
 * tracer SDK, no exporter, and no file of this package that could import one.
 * Read off the real dist, which `pnpm check` and CI build before this lane
 * runs; outside `src/` for the reason `scrub-hooks-dist.test.ts` gives.
 */
const DIST = fileURLToPath(new URL("./dist/", import.meta.url));

/** Every module a built file imports, re-exports from, `import()`s or `require`s — read by the TypeScript scanner. */
const specifiersOf = (source: string) =>
  ts.preProcessFile(source, true, true).importedFiles.map(({ fileName }) => fileName);

describe("the built entries that reach the OpenTelemetry API only", () => {
  it.each(["lane-latency.js", "provider-failure.js"])(
    "%s imports @opentelemetry/api and nothing else",
    (file) => {
      expect(
        existsSync(DIST),
        "dist/ is missing — run `pnpm --filter @matchwire/observability build`",
      ).toBe(true);
      const entry = readFileSync(new URL(file, `file://${DIST}`), "utf8");

      expect(specifiersOf(entry)).toEqual(["@opentelemetry/api"]);
      // The reader sees an import where there is one: the main entry's SDK imports.
      expect(specifiersOf(readFileSync(new URL("index.js", `file://${DIST}`), "utf8"))).toEqual(
        expect.arrayContaining(["@opentelemetry/api", "@opentelemetry/sdk-trace"]),
      );
    },
  );
});
