import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { micromark } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { parseFragment } from "parse5";
import { REPOSITORY_PUBLIC, REPOSITORY_URL } from "../../../scripts/generate-llms-txt.mjs";
import { docsUrl, isDocsLocale } from "../lib/i18n.ts";

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "content", "docs");

function collectMdx(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectMdx(full));
    else if (entry.endsWith(".mdx")) out.push(full);
  }
  return out;
}

function urlForMdx(file) {
  const [locale, ...parts] = relative(DOCS_ROOT, file)
    .replace(/\\/g, "/")
    .replace(/\.mdx$/, "")
    .split("/");
  assert.ok(isDocsLocale(locale), `${file} is outside a locale directory`);
  if (parts.at(-1) === "index") parts.pop();
  return docsUrl(locale, parts);
}

function hrefsFromMdx(markdown) {
  const document = parseFragment(
    micromark(markdown, { extensions: [gfm()], allowDangerousHtml: true }),
  );
  const hrefs = [];
  function visit(node) {
    if (node.nodeName === "a") {
      const href = node.attrs?.find((attribute) => attribute.name === "href")?.value;
      if (href) hrefs.push(href);
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  visit(document);
  return hrefs;
}

function invalidHrefs(hrefs, validUrls, page) {
  const origin = "https://matchwire.dev";
  const prefix = page.slice(0, page.indexOf("/docs"));
  return hrefs.filter((href) => {
    const url = new URL(href, origin + page);
    if (url.origin !== origin) return false;
    if (!/^\/(?:[^/]+\/)?docs(?:\/|$)/.test(url.pathname)) return false;
    // Unprefixed MDX references pass through the localized anchor component.
    const path = /^\/docs(?:[/?#]|$)/.test(href) ? prefix + url.pathname : url.pathname;
    return !validUrls.has(path) || !path.startsWith(`${prefix}/docs`);
  });
}

function brokenLinks(files, validUrls) {
  const broken = [];
  for (const file of files) {
    for (const href of invalidHrefs(
      hrefsFromMdx(readFileSync(file, "utf8")),
      validUrls,
      urlForMdx(file),
    )) {
      broken.push(`${relative(DOCS_ROOT, file)} → ${href}`);
    }
  }
  return broken;
}

const mdxFiles = collectMdx(DOCS_ROOT);
const validUrls = new Set(mdxFiles.map(urlForMdx));

test("Markdown and raw HTML internal links resolve to pages in the same language", () => {
  assert.deepEqual(
    brokenLinks(mdxFiles, validUrls),
    [],
    "broken internal docs links must fail closed",
  );
  assert.deepEqual(hrefsFromMdx('[native](/docs) <a href="/ja/docs/faq">cross</a>'), [
    "/docs",
    "/ja/docs/faq",
  ]);
});

function collectMeta(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectMeta(full));
    else if (entry === "meta.json") out.push(full);
  }
  return out;
}

// fumadocs builds the sidebar from `pages`: without a `...` entry it silently
// leaves out a page the list does not name, and it silently drops a name that
// is no page. So each list must name exactly the pages and folders beside it.
// Separators (`---Title---`) are not pages; a `...` entry lists the rest, so
// a list holding one need only name real pages. The order is the writer's.
test("every navigation lists exactly the pages and folders beside it", () => {
  const metas = collectMeta(DOCS_ROOT);
  assert.ok(metas.length > 0, "the walk must read at least one meta.json");
  for (const meta of metas) {
    const dir = dirname(meta);
    const { pages } = JSON.parse(readFileSync(meta, "utf8"));
    const listed = pages.filter((name) => !/^---.*---$/.test(name) && name !== "...").sort();
    const beside = readdirSync(dir)
      .filter((entry) => (statSync(join(dir, entry)).isDirectory() ? true : entry.endsWith(".mdx")))
      .map((entry) => entry.replace(/\.mdx$/, ""))
      .sort();
    const expected = pages.includes("...")
      ? beside.filter((name) => listed.includes(name))
      : beside;
    assert.deepEqual(listed, expected, relative(DOCS_ROOT, meta));
  }
});

const REPOSITORY_PATH = new URL(REPOSITORY_URL).pathname.toLowerCase();
const REPOSITORY_HOSTS = new Set(["github.com", "raw.githubusercontent.com"]);

function pointsIntoRepository(href) {
  if (!URL.canParse(href)) return false;
  const url = new URL(href);
  if (!REPOSITORY_HOSTS.has(url.hostname.replace(/^www\./, ""))) return false;
  const path = url.pathname.toLowerCase();
  return [REPOSITORY_PATH, `${REPOSITORY_PATH}.git`].some(
    (root) => path === root || path.startsWith(`${root}/`),
  );
}

function repositoryHrefs(files) {
  const found = [];
  for (const file of files) {
    for (const href of hrefsFromMdx(readFileSync(file, "utf8"))) {
      if (pointsIntoRepository(href)) found.push(`${relative(DOCS_ROOT, file)} → ${href}`);
    }
  }
  return found;
}

// The pages link into the source repository exactly when the llms generator
// does: one constant decides both, so the two surfaces never disagree.
test("pages link into the source repository only on the constant's public side", () => {
  assert.ok(mdxFiles.length > 0, "the walk must read at least one page");
  const found = repositoryHrefs(mdxFiles);
  if (REPOSITORY_PUBLIC) assert.ok(found.length > 0, "a public repository is linked somewhere");
  else assert.deepEqual(found, []);
  for (const href of [
    REPOSITORY_URL,
    `${REPOSITORY_URL}.git`,
    `${REPOSITORY_URL}/blob/main/README.md`,
    `${REPOSITORY_URL}#readme`,
    REPOSITORY_URL.replace("https://", "http://www.").replace("matchwire", "Matchwire"),
    "https://raw.githubusercontent.com/matchwire/matchwire/main/README.md",
  ]) {
    assert.deepEqual(hrefsFromMdx(`[code](${href})`).filter(pointsIntoRepository), [href]);
  }
  assert.equal(pointsIntoRepository("https://github.com/matchwire"), false);
  assert.equal(pointsIntoRepository("https://github.com/matchwire/matchwire-site"), false);
  assert.deepEqual(hrefsFromMdx(`\`\`\`bash\ngit clone ${REPOSITORY_URL}.git\n\`\`\``), []);
});
