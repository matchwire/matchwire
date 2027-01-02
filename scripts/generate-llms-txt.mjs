// Both files start with help by market and role, then cover the distribution (ADR-0042).
//
// Every input is read by its own language's parser (mdast for Markdown and
// MDX, parse5 for the HTML a README embeds, yaml for frontmatter), and every
// link, image and fragment is resolved by where it came from: a README path
// is a repository path, a docs page's `/docs/<slug>` is a page on the docs
// origin, and a fragment must name a heading the target really has. The
// resolver refuses a shape it has no rule for (the ledgers below) and the run
// stops red with the file, line and reference — never a quiet 404 in the
// output. The same access setting drives the manuals and both generated files.
//
// Do not hand-edit the outputs — run `pnpm llms`. Deterministic so the
// staleness gate — `--check`, run by `pnpm check` (llms:check) and by the
// same step in `ci.yml`'s `check-rest` lane — is stable.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import GithubSlugger from "github-slugger";
import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mdxFromMarkdown } from "mdast-util-mdx";
import { frontmatter } from "micromark-extension-frontmatter";
import { gfm } from "micromark-extension-gfm";
import { mdxjs } from "micromark-extension-mdxjs";
import { parseFragment } from "parse5";
import { visit } from "unist-util-visit";
import { parse as parseYaml } from "yaml";
import officialHelp from "../apps/docs/lib/official-help.json" with { type: "json" };
import { schemaRows } from "../apps/docs/lib/schema-contracts.ts";
import { buildMcpPageModel } from "../apps/docs/lib/mcp-page-model.ts";

// --- the constants the outputs are built from ---------------------------------

// Keep this deterministic across local checks and CI.
export const REPOSITORY_PUBLIC = true;
export const DOCS_ORIGIN = "https://matchwire.dev";
export const APP_ORIGIN = "https://app.matchwire.ai";
export const REPOSITORY_URL = "https://github.com/matchwire/matchwire";
const REPOSITORY_BLOB = `${REPOSITORY_URL}/blob/main`;
const REPOSITORY_TREE = `${REPOSITORY_URL}/tree/main`;
const REPOSITORY_RAW = "https://raw.githubusercontent.com/matchwire/matchwire/main";
const GITHUB_ACTIONS_ERROR_COMMAND = "::error::";

export const README = "README.md";
export const DOCS_DIR = "apps/docs/content/docs";
const DOCS_LOCALES = ["ja", "zh-Hans", "zh-Hant"];
const SCHEMA_CONTRACTS_DIR = "packages/schema/contracts";

/** Root-relative paths a docs page may reference that are served as static files. */
const STATIC_ARTIFACTS = new Map([["/mcp-tools.json", `${DOCS_ORIGIN}/mcp-tools.json`]]);
/** Community documents linked from the index on the constant's public side. */
const COMMUNITY_DOCS = [
  [".github/CONTRIBUTING.md", "How to contribute"],
  [".github/GOVERNANCE.md", "Project governance"],
  [".github/CODE_OF_CONDUCT.md", "Code of conduct"],
  [".github/SECURITY.md", "Security policy"],
  ["docs/decisions/README.md", "Architecture decision records (engineering, not product docs)"],
];

const SUMMARY =
  "matchwire is an open-core hiring platform. The open-source Community edition focuses on " +
  "community hiring. People can use the web app alone or connect their own AI over MCP.";

function marketGuide(publicRepo) {
  let guide = `# matchwire

> ${SUMMARY}

Check the sign-in address on the invitation or sign-in page. If the market is unclear, ask its operator before recommending account, connection, recovery or billing steps. Use the official help for matchwire.ai. Check which features are available before suggesting Enterprise features on a self-hosted service.

## Official service at app.matchwire.ai

`;
  for (const { role, tasks } of officialHelp) {
    guide += `### ${role}\n\n`;
    for (const { task, path } of tasks) {
      const translations = DOCS_LOCALES.map(
        (locale) => `[${locale}](https://matchwire.ai/${locale.toLowerCase()}${path})`,
      );
      guide += `- [${task}](https://matchwire.ai${path}) · ${translations.join(" · ")}\n`;
    }
    guide += "\n";
  }
  const releases = ["en", ...DOCS_LOCALES].map(
    (locale) => `[${locale}](${docsUrl(locale, "getting-started")})`,
  );
  return (
    guide +
    `## Joining an independent market

Ask the operator which release and extensions the market uses. Choose your release and role in the participant guide (${releases.join(" · ")}). For an unknown release, ask the operator for the matching guide. Community needs no credits. Joining a market requires no installation.

## Distribution manuals for independent markets

For an employees-only site, check that outsiders cannot reach either the web app or the backend. Inviting staff does not restrict candidate registration.

Internal hiring is limited. When matchwire recognizes a candidate's current employer, it excludes the pair from automatic matches. The candidate can apply, but the hiring team cannot propose that job, so the pair cannot open a chat through it. An explicit exclusion that resolves to the employer also blocks the application.

The AI coordinator is built into matchwire. A representative AI is a client the person connects and authorizes. Only the parties and their own AI judge the terms.

Only operators setting up a market should follow installation steps. Contributors can use the source references. ${publicRepo ? `The source repository is public at ${REPOSITORY_URL}.` : "The source repository is private. You need access to follow repository paths or run commands that use the source."}

The static MCP reference describes the tools. A particular connection can use only the tools and permissions available to it.

For vulnerabilities in Community or on matchwire.ai, including Enterprise features, see [private reporting and supported versions](${DOCS_ORIGIN}/docs#report-a-vulnerability-privately). If the form is unavailable, keep details private and check the manual again.

`
  );
}

// --- MDX component ledger ------------------------------------------------------

/**
 * The MDX elements the corpus knows how to render as text. Every JSX element,
 * ESM chunk and expression a page contains is collected first; one that is not
 * in this ledger is a refusal, so a page can never be embedded with a hole
 * where a component stood. Each entry declares the anchors it renders (for
 * fragment resolution) and how to expand the element.
 */
export const MDX_COMPONENTS = {
  SchemaReference: {
    anchors: () => [],
    expand: (_element, { ctx }) =>
      ctx.schemas.map(({ name, major, id }) => `- [${name} v${major}](${id})`).join("\n"),
  },
  McpToolReference: {
    anchors: ({ root }) => {
      const { read, write } = readMcpTools(root);
      return ["read-tools", "write-tools", ...read.map((t) => t.name), ...write.map((t) => t.name)];
    },
    expand: (_element, { ctx }) => expandMcpToolReference(readMcpTools(ctx.root)),
  },
};

/** MDX node types no expander can take: refused wherever they appear. */
const MDX_REFUSED_TYPES = new Set(["mdxjsEsm", "mdxFlowExpression", "mdxTextExpression"]);
/** Reference-style links and images are not in the resolver's ledger. */
const MARKDOWN_REFUSED_TYPES = new Set(["definition", "linkReference", "imageReference"]);

// --- readers -------------------------------------------------------------------

export class LlmsRefusal extends Error {
  constructor(refusals) {
    super(
      `llms: ${refusals.length} reference(s) the generator has no rule for:\n${refusals
        .map((r) => `  ${r.file}:${r.line} ${r.reason}${r.reference ? ` (${r.reference})` : ""}`)
        .join("\n")}`,
    );
    this.refusals = refusals;
  }
}

// --- the MCP tool reference ------------------------------------------------------

const MCP_CONTRACTS_DIR = "packages/mcp/contracts/tools";
const MCP_CONTRACT_FILE = /^(?<name>.+)\.v\d+\.json$/;
/** The pinned wire surface contains exactly these six fields (apps/docs/scripts/sync-mcp-tools.mjs). */
const MCP_SURFACE_KEYS = [
  "name",
  "title",
  "description",
  "inputSchema",
  "outputSchema",
  "annotations",
];

/**
 * The tool contracts, read the way the docs site's sync reads them — exact
 * six keys, name equal to the file's — and partitioned by the same
 * `readOnlyHint` rule the /docs/mcp page uses. A snapshot of another shape is
 * a refusal.
 */
export function readMcpTools(root) {
  const dir = join(root, MCP_CONTRACTS_DIR);
  const refusals = [];
  const tools = [];
  for (const file of readdirSync(dir)
    .filter((f) => MCP_CONTRACT_FILE.test(f))
    .sort()) {
    const path = `${MCP_CONTRACTS_DIR}/${file}`;
    const snapshot = JSON.parse(readFileSync(join(dir, file), "utf8"));
    const keys = Object.keys(snapshot);
    if (
      keys.length !== MCP_SURFACE_KEYS.length ||
      MCP_SURFACE_KEYS.some((k) => !keys.includes(k))
    ) {
      refusals.push({
        file: path,
        line: 1,
        reason: `unexpected snapshot shape (keys: ${keys.join(", ")})`,
      });
      continue;
    }
    const expected = MCP_CONTRACT_FILE.exec(file).groups.name;
    if (snapshot.name !== expected) {
      refusals.push({
        file: path,
        line: 1,
        reason: `snapshot name "${snapshot.name}" != file name`,
      });
      continue;
    }
    tools.push(snapshot);
  }
  if (refusals.length > 0) throw new LlmsRefusal(refusals);
  return buildMcpPageModel(tools);
}

/**
 * `<McpToolReference />` as text: one paragraph naming what the list is and
 * where the schemas live, the read and write groups with each tool's name,
 * title, description and rendered entry, and one paragraph on what the list
 * is not — the tools a connection can call are decided by its door and by
 * the person's authorization or the staff member's role (product canon §5).
 */
function expandMcpToolReference({ read, write }) {
  const entry = (tool) => {
    let text = `### ${tool.name}\n\n`;
    if (tool.title !== undefined) text += `${tool.title}\n\n`;
    if (tool.description !== undefined) text += `${tool.description.trim()}\n\n`;
    return `${text}Rendered entry: ${DOCS_ORIGIN}/docs/mcp/${tool.name}`;
  };
  return [
    "The tools below are the contract pinned from the server's `tools/list`: each tool's name, " +
      "title and description. Every tool's input schema, output schema and annotations are in the " +
      `JSON artifact at ${DOCS_ORIGIN}/mcp-tools.json, and the rendered reference is ${DOCS_ORIGIN}/docs/mcp.`,
    `## Read tools (${read.length})`,
    ...read.map(entry),
    `## Write tools (${write.length})`,
    ...write.map(entry),
    "This list is the static contract, not a connection. Which of these tools a connected AI can " +
      "actually call is decided by the door it entered — `/mcp` for a person, `/mcp/org` for an " +
      "organization's staff — and by what that person authorized (the OAuth consent screen and the " +
      "connection settings) or, on the organization side, by the connected staff member's own " +
      "authority. A tool listed here is not one every connection can use, and a list that matches " +
      "the JSON artifact is not evidence that a connection works.",
  ].join("\n\n");
}

/** Parse Markdown (GFM + YAML frontmatter) or MDX into an mdast tree. */
function parseDocument(source, { mdx }) {
  return fromMarkdown(source, {
    extensions: [gfm(), frontmatter(["yaml"]), ...(mdx ? [mdxjs()] : [])],
    mdastExtensions: [
      gfmFromMarkdown(),
      frontmatterFromMarkdown(["yaml"]),
      ...(mdx ? [mdxFromMarkdown()] : []),
    ],
  });
}

const nodeText = (node) => {
  let text = "";
  visit(node, (child) => {
    if (child.type === "text" || child.type === "inlineCode") text += child.value;
  });
  return text;
};

/**
 * One document as the generator reads it: its tree, frontmatter (parsed by
 * yaml; `{}` when absent), the offset where the body starts, its headings with
 * the ids GitHub and the docs site render (github-slugger, duplicates
 * numbered), and the MDX elements it embeds.
 */
export function readDocument(source, { mdx }) {
  const tree = parseDocument(source, { mdx });
  const first = tree.children[0];
  const meta = first?.type === "yaml" ? (parseYaml(first.value) ?? {}) : {};
  const bodyStart = first?.type === "yaml" ? first.position.end.offset : 0;
  const slugger = new GithubSlugger();
  const headings = [];
  visit(tree, "heading", (node) => {
    const text = nodeText(node);
    headings.push({ depth: node.depth, text, slug: slugger.slug(text) });
  });
  const elements = [];
  visit(tree, (node) => {
    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      elements.push({ kind: "jsx", name: node.name, node });
    } else if (MDX_REFUSED_TYPES.has(node.type)) {
      elements.push({ kind: node.type, name: null, node });
    }
  });
  return { source, tree, meta, bodyStart, headings, elements };
}

/** Attributes that carry a URL; only the three element/attribute pairs below are in the ledger. */
const HTML_URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "srcset",
  "data",
  "poster",
  "cite",
  "action",
  "formaction",
  "ping",
  "longdesc",
  "background",
  "xlink:href",
]);
/** mdast parents under which an html node is a block of its own, not a tag inside a paragraph. */
const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
/** A URL written back into an HTML attribute value. */
const escapeAttribute = (value) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

/** The HTML references inside one html node, with parse5's source locations. */
function htmlReferences(html) {
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const refs = [];
  const walk = (node) => {
    for (const attr of node.attrs ?? []) {
      if (!HTML_URL_ATTRIBUTES.has(attr.name)) continue;
      const isImage =
        (node.nodeName === "img" && attr.name === "src") ||
        (node.nodeName === "source" && attr.name === "srcset");
      const isLink = node.nodeName === "a" && attr.name === "href";
      // parse5 decodes entities in `attr.value`, which is the URL to resolve;
      // the bytes to replace are the raw ones, read from the attribute's own
      // source slice.
      const location = node.sourceCodeLocation.attrs[attr.name];
      const slice = html.slice(location.startOffset, location.endOffset);
      const equals = slice.indexOf("=");
      const isEmptyAttributeSyntax = equals === -1;
      let raw = isEmptyAttributeSyntax ? "" : slice.slice(equals + 1).trim();
      if (/^(".*"|'.*')$/s.test(raw)) raw = raw.slice(1, -1);
      const valueAt = isEmptyAttributeSyntax ? slice.length : slice.indexOf(raw, equals + 1);
      const urls =
        attr.name === "srcset"
          ? attr.value.split(",").map((candidate) => candidate.trim().split(/\s+/)[0])
          : [attr.value];
      refs.push({
        element: node.nodeName,
        attr: attr.name,
        kind: isImage ? "image" : isLink ? "link" : "html",
        urls,
        valueStart: location.startOffset + valueAt,
        valueEnd: location.startOffset + valueAt + raw.length,
      });
    }
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(fragment);
  return { fragment, refs };
}

/**
 * Every link, image and HTML reference in a document, in source order, with
 * the node they come from. The same reader runs over the inputs and over the
 * generated outputs, so the test can match the two sets one to one. An image
 * inside a link and an HTML node inside a paragraph are marked: the rewriter
 * has no rule for either shape and refuses them.
 */
export function collectReferences(source, { mdx }) {
  const tree = parseDocument(source, { mdx });
  const refs = [];
  const walk = (node, ancestors) => {
    if (node.type === "link") {
      refs.push({ kind: "link", url: node.url, node });
    } else if (node.type === "image") {
      refs.push({
        kind: "image",
        url: node.url,
        node,
        insideLink: ancestors.some((a) => a.type === "link"),
      });
    } else if (node.type === "html") {
      const { refs: inner } = htmlReferences(node.value);
      const inline = !FLOW_PARENTS.has(ancestors.at(-1)?.type);
      // Inside a quote or a list item mdast strips the container prefix
      // (`> `, the item's indent) from `value`; a rewrite of a multi-line
      // block would put the value back without it.
      const prefixed =
        source.slice(node.position.start.offset, node.position.end.offset) !== node.value;
      for (const ref of inner) {
        for (const url of ref.urls) {
          refs.push({ kind: ref.kind, url, node, html: ref, inline, prefixed });
        }
      }
    } else if (MARKDOWN_REFUSED_TYPES.has(node.type)) {
      refs.push({ kind: node.type, url: node.url ?? null, node });
    }
    for (const child of node.children ?? []) walk(child, [...ancestors, node]);
  };
  walk(tree, []);
  return refs;
}

// --- resolution ----------------------------------------------------------------

const isAbsolute = (url) => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
const splitFragment = (url) => {
  const i = url.indexOf("#");
  return i === -1 ? [url, null] : [url.slice(0, i), url.slice(i + 1)];
};

/**
 * Decide what one reference becomes. `ctx` carries the document's origin
 * (`readme` or `docs`), its repository path, and the lookups the decision
 * needs. Returns `{ action: "keep" }`, `{ action: "rewrite", url }`,
 * `{ action: "unlink" }` (a private-repository reference) or
 * `{ action: "refuse", reason }`.
 */
function resolveReference(ref, ctx) {
  const { url, kind } = ref;
  if (MARKDOWN_REFUSED_TYPES.has(kind)) {
    return { action: "refuse", reason: `reference-style ${kind} is not in the link ledger` };
  }
  if (kind === "html") {
    return {
      action: "refuse",
      reason: `<${ref.html.element} ${ref.html.attr}> is not in the HTML ledger (a[href], img[src], source[srcset])`,
    };
  }
  const resolution = resolveTarget(url, kind, ctx);
  if (ref.insideLink && resolution.action !== "keep") {
    return { action: "refuse", reason: "image inside a link is not in the link ledger" };
  }
  if (ref.inline && resolution.action !== "keep") {
    return {
      action: "refuse",
      reason: "inline HTML reference: only a block-level HTML element is rewritten",
    };
  }
  if (ref.prefixed && resolution.action === "rewrite") {
    return {
      action: "refuse",
      reason:
        "container prefix on continuation lines: only a one-line HTML block inside a list, quote or footnote is rewritten",
    };
  }
  return resolution;
}

function resolveTarget(url, kind, ctx) {
  const repository = repositoryUrlPath(url);
  if (repository !== null) {
    // A link into the repository on GitHub is a repository reference whatever
    // document carries it: the file must exist, and while the repository is
    // private the link comes off the same way a README path does.
    if (repository.path === null) {
      return ctx.publicRepo ? { action: "keep" } : { action: "unlink", span: url };
    }
    const [target, fragment] = splitFragment(repository.path);
    return resolveRepositoryReference(target, fragment, kind, { ...ctx, path: README });
  }
  if (isAbsolute(url)) return { action: "keep" };
  const [target, fragment] = splitFragment(url);
  if (ctx.origin === "readme") return resolveRepositoryReference(target, fragment, kind, ctx);
  return resolveDocsReference(target, fragment, kind, ctx);
}

/** `https://github.com/matchwire/matchwire/blob/main/x#y` → `{ path: "x#y" }`; other repository URLs → `{ path: null }`; elsewhere → null. */
function repositoryUrlPath(url) {
  if (url !== REPOSITORY_URL && !url.startsWith(`${REPOSITORY_URL}/`)) {
    return url.startsWith(`${REPOSITORY_RAW}/`)
      ? { path: url.slice(REPOSITORY_RAW.length + 1) }
      : null;
  }
  for (const base of [REPOSITORY_BLOB, REPOSITORY_TREE]) {
    if (url.startsWith(`${base}/`)) return { path: url.slice(base.length + 1) };
  }
  return { path: null };
}

function resolveRepositoryReference(target, fragment, kind, ctx) {
  if (target === "") {
    if (fragment === null) return { action: "refuse", reason: "empty reference" };
    if (!ctx.anchorsOf(ctx.path).has(fragment)) {
      return { action: "refuse", reason: `no heading #${fragment} in ${ctx.path}` };
    }
    return ctx.publicRepo
      ? { action: "rewrite", url: `${REPOSITORY_BLOB}/${ctx.path}#${fragment}` }
      : { action: "unlink" };
  }
  if (target.startsWith("/")) {
    return { action: "refuse", reason: "root-relative path in a repository document" };
  }
  const path = posix.normalize(posix.join(posix.dirname(ctx.path), target));
  if (path.startsWith("../") || path === "..") {
    return { action: "refuse", reason: "path escapes the repository" };
  }
  if (!existsSync(join(ctx.root, path))) {
    return { action: "refuse", reason: `no such file in the repository: ${path}` };
  }
  const directory = statSync(join(ctx.root, path)).isDirectory();
  if (fragment !== null) {
    if (directory || !/\.mdx?$/.test(path)) {
      return { action: "refuse", reason: `#${fragment} on a non-Markdown target ${path}` };
    }
    if (!ctx.anchorsOf(path).has(fragment)) {
      return { action: "refuse", reason: `no heading #${fragment} in ${path}` };
    }
  }
  if (kind === "image" && directory) {
    return { action: "refuse", reason: `image source is a directory: ${path}` };
  }
  if (!ctx.publicRepo)
    return { action: "unlink", span: `${path}${fragment === null ? "" : `#${fragment}`}` };
  const base = kind === "image" ? REPOSITORY_RAW : directory ? REPOSITORY_TREE : REPOSITORY_BLOB;
  return { action: "rewrite", url: `${base}/${path}${fragment === null ? "" : `#${fragment}`}` };
}

function resolveDocsReference(target, fragment, kind, ctx) {
  if (kind === "image") return { action: "refuse", reason: "docs page image is not in the ledger" };
  if (target === "") {
    if (fragment === null) return { action: "refuse", reason: "empty reference" };
    if (!ctx.anchorsOf(ctx.path).has(fragment)) {
      return { action: "refuse", reason: `no heading #${fragment} in ${ctx.path}` };
    }
    return { action: "rewrite", url: `${ctx.pageUrl}#${fragment}` };
  }
  if (STATIC_ARTIFACTS.has(target)) {
    if (fragment !== null) return { action: "refuse", reason: `#${fragment} on a static artifact` };
    return { action: "rewrite", url: STATIC_ARTIFACTS.get(target) };
  }
  if (target === "/docs" || target.startsWith("/docs/")) {
    const slug = target.slice("/docs".length).replace(/^\//, "");
    const page = ctx.docsPages.get(slug);
    if (page === undefined) {
      return { action: "refuse", reason: `no English docs page for ${target}` };
    }
    if (fragment !== null) {
      if (!ctx.anchorsOf(page).has(fragment)) {
        return { action: "refuse", reason: `no heading #${fragment} in ${page}` };
      }
    }
    return {
      action: "rewrite",
      url: `${DOCS_ORIGIN}${target}${fragment === null ? "" : `#${fragment}`}`,
    };
  }
  return { action: "refuse", reason: "path is neither /docs/<slug> nor a served static artifact" };
}

// --- rewriting -----------------------------------------------------------------

const applyEdits = (source, edits) => {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = source;
  let floor = Number.POSITIVE_INFINITY;
  for (const edit of sorted) {
    if (edit.end > floor) throw new Error("llms: overlapping edits");
    floor = edit.start;
  }
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
};

/** The text an HTML fragment keeps once its links and images are unlinked. */
function htmlAsText(fragment) {
  let text = "";
  const walk = (node) => {
    if (node.nodeName === "#text") {
      text += node.value;
      return;
    }
    if (node.nodeName === "img") {
      text += ` ${node.attrs.find((a) => a.name === "alt")?.value ?? ""} `;
      return;
    }
    for (const child of node.childNodes ?? []) walk(child);
    if (node.nodeName === "a") {
      const href = node.attrs.find((a) => a.name === "href")?.value;
      if (href !== undefined && !isAbsolute(href)) text += ` (\`${href}\`)`;
    }
  };
  walk(fragment);
  return text.replace(/\s+/g, " ").trim();
}

const linkLabel = (source, node) =>
  node.children.length === 0
    ? ""
    : source.slice(
        node.children[0].position.start.offset,
        node.children.at(-1).position.end.offset,
      );

const linkTitle = (node) => (node.title == null ? "" : ` "${node.title}"`);

function rewriteHtmlNodes(htmlNodes, edits) {
  for (const [node, entries] of htmlNodes) {
    if (entries.every(({ resolution }) => resolution.action === "keep")) continue;
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    if (entries.some(({ resolution }) => resolution.action === "unlink")) {
      edits.push({ start, end, text: htmlAsText(htmlReferences(node.value).fragment) });
      continue;
    }
    const inner = [];
    const byAttr = new Map();
    for (const { ref, resolution } of entries) {
      const key = ref.html.valueStart;
      if (!byAttr.has(key)) byAttr.set(key, { html: ref.html, urls: [], changed: false });
      const entry = byAttr.get(key);
      entry.urls.push(resolution.action === "keep" ? ref.url : resolution.url);
      if (resolution.action !== "keep") entry.changed = true;
    }
    for (const { html, urls, changed } of byAttr.values()) {
      if (!changed) continue;
      const value = node.value.slice(html.valueStart, html.valueEnd);
      let text = value;
      if (html.attr === "srcset") {
        let i = 0;
        text = value
          .split(",")
          .map((candidate) =>
            candidate.replace(candidate.trim().split(/\s+/)[0], escapeAttribute(urls[i++])),
          )
          .join(",");
      } else {
        text = escapeAttribute(urls[0]);
      }
      inner.push({ start: html.valueStart, end: html.valueEnd, text });
    }
    edits.push({ start, end, text: applyEdits(node.value, inner) });
  }
}

/**
 * Rewrite one document's references in place: the bytes outside a rewritten
 * node are the input's. Returns the rewritten source and the resolution
 * record per reference; refusals are collected, not thrown.
 */
function rewriteReferences(source, { mdx, ctx, expanders = new Map() }) {
  const refs = collectReferences(source, { mdx });
  const edits = [];
  const records = [];
  const refusals = [];
  const htmlNodes = new Map();
  for (const ref of refs) {
    const resolution = resolveReference(ref, ctx);
    records.push({ kind: ref.kind, url: ref.url, ...resolution });
    if (resolution.action === "refuse") {
      refusals.push({
        file: ctx.path,
        line: ref.node.position.start.line,
        reason: resolution.reason,
        reference: ref.url,
      });
      continue;
    }
    const { node } = ref;
    if (node.type === "html") {
      if (!htmlNodes.has(node)) htmlNodes.set(node, []);
      htmlNodes.get(node).push({ ref, resolution });
      continue;
    }
    if (resolution.action === "keep") continue;
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    if (node.type === "image") {
      edits.push({
        start,
        end,
        text:
          resolution.action === "unlink"
            ? (node.alt ?? "")
            : `![${node.alt ?? ""}](${resolution.url})`,
      });
      continue;
    }
    const label = linkLabel(source, node);
    if (resolution.action === "unlink") {
      const span = resolution.span ?? ref.url;
      const [target] = splitFragment(span);
      edits.push({ start, end, text: target === "" ? label : `${label} (\`${span}\`)` });
    } else {
      edits.push({ start, end, text: `[${label}](${resolution.url}${linkTitle(node)})` });
    }
  }
  rewriteHtmlNodes(htmlNodes, edits);
  for (const [element, expander] of expanders) {
    edits.push({
      start: element.position.start.offset,
      end: element.position.end.offset,
      text: expander.expand(element, { source, ctx }),
    });
  }
  return { text: applyEdits(source, edits), records, refusals };
}

// --- the corpus ----------------------------------------------------------------

const indexFirst = (a, b) => {
  const ai = a.endsWith("index.mdx") ? 0 : 1;
  const bi = b.endsWith("index.mdx") ? 0 : 1;
  return ai - bi || (a < b ? -1 : a > b ? 1 : 0);
};

/** Every .mdx under `dir`, index pages first at each level, subdirectories after files. */
const walkDocs = (root, dir) => {
  const entries = readdirSync(join(root, dir), { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith(".mdx"))
    .map((e) => `${dir}/${e.name}`)
    .sort(indexFirst);
  const subdirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => `${dir}/${e.name}`)
    .sort();
  return [...files, ...subdirs.flatMap((sub) => walkDocs(root, sub))];
};

/** `apps/docs/content/docs/en/connect/index.mdx` → `connect`; `.../en/index.mdx` → ``. */
const docsSlug = (path) => {
  const rel = path.slice(`${DOCS_DIR}/en/`.length, -".mdx".length);
  return rel === "index" ? "" : rel.endsWith("/index") ? rel.slice(0, -"/index".length) : rel;
};
const docsUrl = (locale, slug) =>
  `${DOCS_ORIGIN}${locale === "en" ? "" : `/${locale}`}/docs${slug === "" ? "" : `/${slug}`}`;

/**
 * Generate both outputs from the tree at `root`. Returns the outputs, the
 * resolution record of every input reference (for the tests)
 * and the MDX elements detected per page. Throws `LlmsRefusal` when any
 * reference or element has no rule.
 */
export function generate(
  root,
  { publicRepo = REPOSITORY_PUBLIC, components = MDX_COMPONENTS } = {},
) {
  const read = (p) => readFileSync(join(root, p), "utf8");
  const docPaths = walkDocs(root, `${DOCS_DIR}/en`);
  const docsPages = new Map(docPaths.map((path) => [docsSlug(path), path]));
  const documents = new Map();
  const documentOf = (path) => {
    if (!documents.has(path))
      documents.set(path, readDocument(read(path), { mdx: path.endsWith(".mdx") }));
    return documents.get(path);
  };
  const refusals = [];
  const detected = [];
  const expanderMaps = new Map();
  const expandersOf = (path) => {
    if (expanderMaps.has(path)) return expanderMaps.get(path);
    const expanders = new Map();
    expanderMaps.set(path, expanders);
    for (const element of documentOf(path).elements) {
      if (element.kind === "jsx") detected.push([path, element.name]);
      const expander = element.kind === "jsx" ? components[element.name] : undefined;
      if (expander === undefined) {
        refusals.push({
          file: path,
          line: element.node.position.start.line,
          reason: `MDX ${element.kind === "jsx" ? `element <${element.name}>` : element.kind} has no expander`,
        });
        continue;
      }
      expanders.set(element.node, expander);
    }
    return expanders;
  };
  const anchors = new Map();
  const anchorsOf = (path) => {
    if (!anchors.has(path)) {
      const set = new Set(documentOf(path).headings.map((h) => h.slug));
      if (path.endsWith(".mdx")) {
        for (const expander of expandersOf(path).values()) {
          for (const anchor of expander.anchors({ root })) set.add(anchor);
        }
      }
      anchors.set(path, set);
    }
    return anchors.get(path);
  };
  const schemaDir = join(root, SCHEMA_CONTRACTS_DIR);
  const schemas = existsSync(schemaDir) ? schemaRows(schemaDir) : [];
  const contextFor = (path) => ({
    schemas,
    root,
    path,
    origin: path.endsWith(".mdx") ? "docs" : "readme",
    pageUrl: path.endsWith(".mdx") ? docsUrl("en", docsSlug(path)) : null,
    publicRepo,
    docsPages,
    anchorsOf,
  });
  const records = [];

  // --- /llms-full.txt: the corpus, embedded whole ------------------------------
  const guide = marketGuide(publicRepo);
  let full = guide;
  const readme = documentOf(README);
  const readmeRewrite = rewriteReferences(readme.source, { mdx: false, ctx: contextFor(README) });
  refusals.push(...readmeRewrite.refusals);
  records.push(...readmeRewrite.records.map((r) => ({ file: README, ...r })));
  full += `**Distribution README for operators and contributors. Check source access before setup.**\n\n<!-- ===== ${README} ===== -->\n\n${readmeRewrite.text.trim()}\n\n`;
  const pages = [];
  for (const path of docPaths) {
    const doc = documentOf(path);
    if (typeof doc.meta.title !== "string") {
      refusals.push({ file: path, line: 1, reason: "frontmatter has no string title" });
      continue;
    }
    const expanders = expandersOf(path);
    const rewrite = rewriteReferences(doc.source, { mdx: true, ctx: contextFor(path), expanders });
    refusals.push(...rewrite.refusals);
    records.push(...rewrite.records.map((r) => ({ file: path, ...r })));
    const slug = docsSlug(path);
    const translations = DOCS_LOCALES.filter((locale) =>
      existsSync(join(root, `${DOCS_DIR}/${locale}/${path.slice(`${DOCS_DIR}/en/`.length)}`)),
    );
    pages.push({
      path,
      slug,
      title: doc.meta.title,
      description: doc.meta.description,
      translations,
    });
    full += `<!-- ===== ${path} ===== -->\n\n**Distribution manual for independent markets.**\n\n# ${doc.meta.title}\n\n`;
    if (typeof doc.meta.description === "string") full += `> ${doc.meta.description}\n\n`;
    full += `${rewrite.text.slice(doc.bodyStart).trim()}\n\n`;
  }

  // --- /llms.txt: the index ------------------------------------------------------
  let llms =
    guide +
    `[Full README and English manuals](${APP_ORIGIN}/llms-full.txt) · [MCP tool schemas](${DOCS_ORIGIN}/mcp-tools.json)\n\n`;
  const readmeTitle = readme.headings.find((h) => h.depth === 1)?.text ?? "matchwire";
  llms += publicRepo
    ? `- [${readmeTitle}](${REPOSITORY_BLOB}/${README}): Project overview and self-host quickstart\n`
    : `- [${readmeTitle}](${APP_ORIGIN}/llms-full.txt): Project overview and self-host quickstart (see the distribution section)\n`;
  for (const page of pages) {
    const suffix =
      page.translations.length === 0
        ? ""
        : ` — ${page.translations.map((locale) => `${locale}: ${docsUrl(locale, page.slug)}`).join(", ")}`;
    llms += `- [${page.title}](${docsUrl("en", page.slug)}): ${page.description ?? ""}${suffix}\n`;
  }
  llms += "\n## Reference\n\n";
  // The last row for each name is its highest numeric major.
  const latest = new Map(schemas.map((row) => [row.name, row]));
  for (const { name: contract, major, id } of latest.values()) {
    llms += `- [${contract} schema v${major}](${id}): JSON Schema of the ${contract} document contract, served at its \`$id\`\n`;
  }
  if (publicRepo) {
    llms += "\n## Optional\n\n";
    for (const [path, desc] of COMMUNITY_DOCS) {
      if (!existsSync(join(root, path))) {
        refusals.push({ file: path, line: 1, reason: "community document is missing" });
        continue;
      }
      const h1 = documentOf(path).headings.find((h) => h.depth === 1)?.text ?? path;
      llms += `- [${h1}](${REPOSITORY_BLOB}/${path}): ${desc}\n`;
    }
  }

  if (refusals.length > 0) throw new LlmsRefusal(refusals);
  return {
    outputs: new Map([
      ["apps/web/public/llms.txt", llms],
      ["apps/web/public/llms-full.txt", full],
    ]),
    records,
    detected,
    pages,
  };
}

// --- CLI ---------------------------------------------------------------------------

export function main(argv, root) {
  const checkMode = argv.length === 1 && argv[0] === "--check";
  if (!checkMode && argv.length > 0) {
    console.error("usage: node scripts/generate-llms-txt.mjs [--check]");
    return 1;
  }
  let outputs;
  try {
    ({ outputs } = generate(root));
  } catch (error) {
    if (!(error instanceof LlmsRefusal)) throw error;
    const prefix = process.env.GITHUB_ACTIONS === "true" ? GITHUB_ACTIONS_ERROR_COMMAND : "";
    console.error(`${prefix}${error.message}`);
    return 1;
  }
  if (checkMode) {
    const drift = [];
    for (const [rel, content] of outputs) {
      let actual;
      try {
        actual = readFileSync(join(root, rel), "utf8");
      } catch {
        drift.push(`missing: ${rel}`);
        continue;
      }
      if (actual !== content) drift.push(`stale or hand-edited: ${rel}`);
    }
    if (drift.length > 0) {
      const prefix = process.env.GITHUB_ACTIONS === "true" ? GITHUB_ACTIONS_ERROR_COMMAND : "";
      console.error(
        `${prefix}llms outputs are stale or hand-edited. Run 'pnpm llms' and commit the result.`,
      );
      for (const line of drift.sort()) console.error(`  ${line}`);
      return 1;
    }
    process.stdout.write(
      `Checked ${outputs.size} generated files — in sync with the repository Markdown.\n`,
    );
    return 0;
  }
  mkdirSync(join(root, "apps/web/public"), { recursive: true });
  for (const [rel, content] of outputs) writeFileSync(join(root, rel), content);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2), dirname(dirname(fileURLToPath(import.meta.url)))));
}
