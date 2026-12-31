import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { mdxFromMarkdown } from "mdast-util-mdx";
import { frontmatter } from "micromark-extension-frontmatter";
import { mdxjs } from "micromark-extension-mdxjs";
import ts from "typescript";
import { visit } from "unist-util-visit";
import { type DocsLocale, docsLocales } from "../lib/i18n.ts";
import { type McpToolSurface, mcpLabels } from "../lib/mcp-page-model.ts";
import {
  GENERATED_BODY_INPUTS,
  type PageSource,
  generatedComponentsUsed,
  pageVersion,
  pageVersions,
} from "../lib/page-versions.ts";

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HEX64 = /^[0-9a-f]{64}$/;
const bytes = (text: string) => new TextEncoder().encode(text);
const manual = (text: string): PageSource => ({ kind: "manual", mdx: bytes(text) });

const read: McpToolSurface = {
  name: "list_things",
  title: "List things",
  description: "Lists the things.",
  inputSchema: { type: "object", properties: {} },
  outputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
};
const write: McpToolSurface = {
  name: "save_thing",
  title: "Save a thing",
  description: "Saves one thing.",
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  outputSchema: { type: "object" },
  annotations: { readOnlyHint: false },
};
const TOOLS = [read, write];
const PROSE = "---\ntitle: Guide\n---\n\nA page of prose.\n";
const INDEX = "---\ntitle: MCP tools\n---\n\nEvery tool.\n\n<McpToolReference />\n";

test("a manual page's version is its MDX bytes: equal for equal input, different for one byte", () => {
  const version = pageVersion(manual(PROSE), TOOLS);
  assert.match(version, HEX64);
  assert.equal(pageVersion(manual(PROSE), TOOLS), version);
  assert.notEqual(pageVersion(manual(`${PROSE} `), TOOLS), version);
  assert.notEqual(pageVersion(manual(PROSE.replace("prose", "prosf")), TOOLS), version);
  // A page of prose reads no tool: any change to the tools leaves it alone.
  assert.equal(pageVersion(manual(PROSE), []), version);
  assert.equal(pageVersion(manual(PROSE), [{ ...read, title: "Other" }, write]), version);
});

test("the tool index changes with the tools' names, titles, descriptions and Read/Write marks, never with a schema", () => {
  const version = pageVersion(manual(INDEX), TOOLS);
  assert.match(version, HEX64);
  assert.equal(pageVersion(manual(INDEX), [write, read]), version, "order of the aggregate");
  const changed: [string, McpToolSurface[]][] = [
    ["a tool added", [...TOOLS, { ...read, name: "list_others" }]],
    ["a tool removed", [read]],
    ["a name", [{ ...read, name: "list_thingz" }, write]],
    ["a title", [{ ...read, title: "List the things" }, write]],
    ["a title removed", [{ ...read, title: undefined }, write]],
    ["a description", [read, { ...write, description: "Saves it." }]],
    ["Read to Write", [{ ...read, annotations: {} }, write]],
    ["Write to Read", [read, { ...write, annotations: { readOnlyHint: true } }]],
  ];
  const seen = new Set([version]);
  for (const [label, tools] of changed) {
    const next = pageVersion(manual(INDEX), tools);
    assert.equal(seen.has(next), false, label);
    seen.add(next);
  }
  for (const tools of [
    [{ ...read, inputSchema: { type: "object", properties: { q: { type: "string" } } } }, write],
    [read, { ...write, outputSchema: { type: "string" } }],
    [{ ...read, annotations: { readOnlyHint: true, idempotentHint: true } }, write],
  ])
    assert.equal(pageVersion(manual(INDEX), tools), version, "a schema-only change");
  // Its own MDX still counts, and the same bytes without the component differ.
  assert.notEqual(pageVersion(manual(`${INDEX}\nMore.\n`), TOOLS), version);
  assert.notEqual(
    pageVersion(manual(INDEX.replace("<McpToolReference />", "")), TOOLS),
    pageVersion(manual(INDEX), TOOLS),
  );
});

test("a tool page changes with its own contract and with nothing else", () => {
  const source: PageSource = { kind: "tool", tool: read };
  const version = pageVersion(source, TOOLS);
  assert.match(version, HEX64);
  assert.equal(pageVersion({ kind: "tool", tool: { ...read } }, []), version);
  assert.equal(pageVersion(source, [read, { ...write, title: "Other" }]), version);
  const variants: McpToolSurface[] = [
    { ...read, title: "List the things" },
    { ...read, description: "Lists them." },
    { ...read, inputSchema: { type: "object", properties: { q: { type: "string" } } } },
    { ...read, outputSchema: { type: "array" } },
    { ...read, annotations: { readOnlyHint: false } },
  ];
  const seen = new Set([version]);
  for (const tool of variants) {
    const next = pageVersion({ kind: "tool", tool }, TOOLS);
    assert.equal(seen.has(next), false, JSON.stringify(tool));
    seen.add(next);
  }
  // A manual page and a tool page never share a version by sharing bytes.
  assert.notEqual(pageVersion(manual(JSON.stringify(read)), TOOLS), version);
});

test("translation, schema and label edits change only the bodies that use them", () => {
  function versions(edit: "translation" | "schema" | "label" | "none") {
    const versions = new Map<string, string>();
    for (const locale of docsLocales) {
      const labels = { ...mcpLabels[locale] };
      const tool = { ...read };
      if (edit === "schema") tool.outputSchema = {};
      if (locale === "ja") {
        if (edit === "translation") tool.description = "一覧を取得します。";
        if (edit === "label") labels.input = "入力形式";
      }
      const tools = [tool, write];
      versions.set(`${locale}/index`, pageVersion(manual(INDEX), tools, labels));
      for (const item of tools)
        versions.set(
          `${locale}/${item.name}`,
          pageVersion({ kind: "tool", tool: item }, tools, labels),
        );
    }
    return versions;
  }
  const original = versions("none");
  const changed = (edit: "translation" | "schema" | "label") =>
    [...versions(edit)].filter(([key, value]) => original.get(key) !== value).map(([key]) => key);
  assert.deepEqual(changed("translation"), ["ja/index", "ja/list_things"]);
  assert.deepEqual(
    changed("schema"),
    docsLocales.map((locale) => `${locale}/list_things`),
  );
  assert.deepEqual(changed("label"), ["ja/list_things", "ja/save_thing"]);
});

const ORIGIN = "https://docs.example";
const page = (path: string, source: PageSource, locale: DocsLocale = "en") => ({
  locale,
  url: `${ORIGIN}${path}`,
  source,
});
const SITE = [
  page("/docs", manual(PROSE)),
  page("/docs/mcp", manual(INDEX)),
  page("/docs/mcp/list_things", { kind: "tool", tool: read }),
  page("/ja/docs", manual("---\ntitle: 手引き\n---\n\n本文。\n"), "ja"),
];
const tools = { en: TOOLS, ja: TOOLS, "zh-Hans": TOOLS, "zh-Hant": TOOLS };
const versionsOf = (pages: typeof SITE) =>
  pageVersions({ origin: ORIGIN, schemas: [], urls: pages.map(({ url }) => url), pages, tools });

test("the document lists each page once under the origin, in a stable order", () => {
  const document = versionsOf(SITE);
  assert.equal(document.origin, ORIGIN);
  assert.deepEqual(Object.keys(document.pages), SITE.map(({ url }) => url).sort());
  for (const version of Object.values(document.pages)) assert.match(version, HEX64);
  assert.deepEqual(versionsOf([...SITE].reverse()), document);
  assert.equal(JSON.stringify(versionsOf([...SITE].reverse())), JSON.stringify(document));
});

test("only a page listing document schemas changes when a frozen major appears", () => {
  const pages = [...SITE, page("/docs/reference", manual(`${INDEX}<SchemaReference />`))];
  const site = { origin: ORIGIN, urls: pages.map(({ url }) => url), pages, tools };
  const row = (major: number) => ({
    name: "profile",
    major,
    id: `${ORIGIN}/schema/profile/${major}`,
    path: `/schema/profile/${major}`,
  });
  const before = pageVersions({ ...site, schemas: [row(2)] }).pages;
  const after = pageVersions({ ...site, schemas: [row(1), row(2)] }).pages;
  assert.deepEqual(
    Object.keys(before).filter((url) => before[url] !== after[url]),
    [`${ORIGIN}/docs/reference`],
  );
});

test("adding or removing a page in one language changes no other page's version", () => {
  const before = versionsOf(SITE).pages;
  const added = versionsOf([
    ...SITE,
    page("/zh-Hans/docs", manual("新的一页。\n"), "zh-Hans"),
  ]).pages;
  const removed = versionsOf(SITE.filter(({ url }) => !url.includes("/ja/"))).pages;
  for (const [url, version] of Object.entries(before)) {
    assert.equal(added[url], version, url);
    if (url in removed) assert.equal(removed[url], version, url);
  }
  assert.equal(Object.keys(added).length, SITE.length + 1);
  assert.equal(Object.keys(removed).length, SITE.length - 1);
});

test("a page list that is not the sitemap's is refused", () => {
  const urls = SITE.map(({ url }) => url);
  const refuse = (input: { urls: string[]; pages: typeof SITE }) =>
    assert.throws(
      () => pageVersions({ origin: ORIGIN, tools, schemas: [], ...input }),
      /page versions/,
    );
  refuse({ urls: urls.slice(1), pages: SITE });
  refuse({ urls: [...urls, `${ORIGIN}/docs/extra`], pages: SITE });
  refuse({ urls: [...urls.slice(1), `${ORIGIN}/docs/other`], pages: SITE });
  refuse({ urls: [...urls, urls[0] as string], pages: [...SITE, SITE[0] as (typeof SITE)[0]] });
  refuse({ urls: [urls[0] as string, urls[0] as string], pages: SITE.slice(0, 2) });
});

/** The names `source` (mdx-components.tsx) puts into the object it returns, spreads aside. */
function componentNames(source: string): string[] {
  const file = ts.createSourceFile("mdx-components.tsx", source, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isReturnStatement(node) && node.expression) {
      assert.ok(ts.isObjectLiteralExpression(node.expression), "the components are one literal");
      for (const property of node.expression.properties) {
        if (ts.isSpreadAssignment(property)) continue;
        assert.ok(property.name && ts.isIdentifier(property.name), property.getText(file));
        names.push(property.name.text);
      }
      return;
    }
    // A component's own body returns JSX, not the component table.
    if (ts.isArrowFunction(node)) return;
    ts.forEachChild(node, walk);
  };
  walk(file);
  return names;
}

const added = (source: string) =>
  componentNames(source)
    .filter((name) => !(name in defaultMdxComponents))
    .sort();

test("every component mdx-components.tsx adds to Fumadocs's own is a declared version input", () => {
  const source = readFileSync(join(DOCS_ROOT, "mdx-components.tsx"), "utf8");
  assert.ok(componentNames(source).includes("a"), "the reader sees the literal");
  assert.ok("a" in defaultMdxComponents);
  assert.deepEqual(added(source), Object.keys(GENERATED_BODY_INPUTS).sort());
});

function mdxFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mdx"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

/** The JSX element names an MDX document uses, by MDX's own parser. */
function jsxNames(text: string): Set<string> {
  const tree = fromMarkdown(text, {
    extensions: [frontmatter(["yaml"]), mdxjs()],
    mdastExtensions: [frontmatterFromMarkdown(["yaml"]), mdxFromMarkdown()],
  });
  const names = new Set<string>();
  visit(tree, (node) => {
    if (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") return;
    if (typeof node.name === "string") names.add(node.name);
  });
  return names;
}

test("the component a version reads for is the component the page's MDX really uses", () => {
  const files = mdxFiles(join(DOCS_ROOT, "content/docs"));
  const declared = Object.keys(GENERATED_BODY_INPUTS);
  const users: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const parsed = declared.filter((name) => jsxNames(text).has(name));
    assert.deepEqual(generatedComponentsUsed(text), parsed, file);
    if (parsed.length > 0) users.push(file.slice(DOCS_ROOT.length + 1));
  }
  assert.ok(users.length > 0, "no page uses a generated component");
  assert.deepEqual(generatedComponentsUsed("<McpToolReferenceTable />"), []);
  assert.deepEqual(generatedComponentsUsed("<McpToolReference>"), ["McpToolReference"]);
  assert.deepEqual(generatedComponentsUsed("<McpToolReference\n  />"), ["McpToolReference"]);
});
