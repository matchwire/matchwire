import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build, type Rollup } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * What Tailwind's walk of this app reads, by Tailwind's own reading of
 * `app/app.css` (docs/decisions/0062).
 *
 * `@matchwire/web#build` leaves Markdown, test files and a Dockerfile at the
 * app's root out of its hash (turbo.json), so turbo replays the stylesheet
 * across an edit to one of them. That is true only while the walk does not
 * read them, and what says so is three `@source not` lines in the stylesheet.
 * This file hands the stylesheet as it is on disk to Tailwind over a small app
 * of its own, where each file spells one class no other does, and reads the
 * CSS that comes out: a line taken out of the stylesheet, or a Tailwind that
 * reads the lines another way, puts a left-out file's class in it.
 */

/** An arbitrary value no stylesheet would carry by chance: `mt-[<n>px]` writes `<n>px`. */
const mark = (n: number) => ({ class: `mt-[${n}px]`, written: `${n}px` });

/** The files the walk leaves out, app-relative: each kind, at the root and deep, in every lane's spelling. */
const LEFT_OUT = [
  ["README.md", mark(70001)],
  ["app/routes/deep/NOTES.md", mark(70002)],
  ["app/unit.test.ts", mark(70003)],
  ["app/routes/deep/view.integration.test.tsx", mark(70004)],
  ["app/version.release.test.ts", mark(70005)],
  ["scripts/tool.test.mjs", mark(70006)],
  ["Dockerfile", mark(70007)],
] as const;

/** The files it still reads: source, and the names that only look like one of the three kinds. */
const READ = [
  ["app/routes/page.tsx", mark(80001)],
  ["app/content/page.mdx", mark(80002)],
  ["app/test-instance.ts", mark(80003)],
  ["app/testing/harness.ts", mark(80004)],
  ["docker/Dockerfile", mark(80005)],
  ["Dockerfile.dev", mark(80006)],
  ["app/markdown.ts", mark(80007)],
] as const;

const HERE = dirname(fileURLToPath(import.meta.url));
const parent = mkdtempSync(join(tmpdir(), "mw-app-css-sources-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

/**
 * An app under `parent` with the given stylesheet at `app/app.css` — the same
 * place under its root as the real one, since the lines name files relative
 * to the stylesheet — and every file of both lists. `node_modules` is this
 * app's, so `@import "tailwindcss"` resolves to the Tailwind the build runs.
 */
function appWith(name: string, stylesheet: string): string {
  const root = join(parent, name);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put("app/app.css", stylesheet);
  for (const [path, { class: spelled }] of [...LEFT_OUT, ...READ]) {
    put(path, `const className = "${spelled}";\n`);
  }
  symlinkSync(join(HERE, "node_modules"), join(root, "node_modules"), "dir");
  return root;
}

/** The stylesheet Vite and Tailwind build from the app's `app/app.css`. */
async function builtCss(root: string): Promise<string> {
  const output = (await build({
    configFile: false,
    root,
    logLevel: "silent",
    plugins: [tailwindcss()],
    build: { write: false, minify: false, rollupOptions: { input: join(root, "app/app.css") } },
  })) as Rollup.RollupOutput;
  return output.output
    .flatMap((chunk) => (chunk.type === "asset" && chunk.fileName.endsWith(".css") ? [chunk] : []))
    .map((asset) => (typeof asset.source === "string" ? asset.source : ""))
    .join("\n");
}

/** The paths of `files` whose class the stylesheet carries. */
const written = (css: string, files: readonly (readonly [string, { written: string }])[]) =>
  files.filter(([, { written: value }]) => css.includes(value)).map(([path]) => path);

describe("Tailwind's walk of the app, read from app/app.css as it is on disk", () => {
  const STYLESHEET = readFileSync(join(HERE, "app/app.css"), "utf8");
  let css = "";
  let bare = "";
  beforeAll(async () => {
    css = await builtCss(appWith("as-written", STYLESHEET));
    // The same app under a stylesheet that says nothing about the walk.
    bare = await builtCss(appWith("bare", '@import "tailwindcss";\n'));
  }, 120_000);

  it("writes no class that only Markdown, a test file or the root Dockerfile spells", () => {
    expect(written(css, LEFT_OUT)).toStrictEqual([]);
  });

  it("still writes the class of every other file, the look-alike names included", () => {
    expect(written(css, READ)).toStrictEqual(READ.map(([path]) => path));
    // The stylesheet's own vocabulary came through: the build read the real file.
    expect(css).toContain("--color-wire");
  });

  it("and it is the stylesheet's lines that leave them out: without them Tailwind reads every one", () => {
    expect(written(bare, LEFT_OUT)).toStrictEqual(LEFT_OUT.map(([path]) => path));
    expect(written(bare, READ)).toStrictEqual(READ.map(([path]) => path));
  });
});
