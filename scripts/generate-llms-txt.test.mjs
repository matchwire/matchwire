// Offline acceptance tests for generate-llms-txt.mjs (ADR-0042): the readers
// (mdast, parse5, yaml), the origin-aware link resolution in both repository
// states, the refusal ledgers, the index shape, the input ⇄ output reference
// identity, and the CLI's exit contract — all over small fixture trees under
// a mkdtemp parent. The one test on the real tree pins the MCP tools'
// read/write split. No network: `fetch` is removed before the module loads.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

globalThis.fetch = undefined;

const {
  APP_ORIGIN,
  DOCS_DIR,
  DOCS_ORIGIN,
  LlmsRefusal,
  README,
  REPOSITORY_URL,
  collectReferences,
  generate,
  main,
  readDocument,
  readMcpTools,
} = await import("./generate-llms-txt.mjs");
const { buildMcpPageModel } = await import("../apps/docs/lib/mcp-page-model.ts");

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PARENT = mkdtempSync(join(tmpdir(), "llms-"));
after(() => rmSync(PARENT, { recursive: true, force: true }));

const page = (title, body) => `---\ntitle: ${title}\ndescription: About ${title}\n---\n\n${body}\n`;

/**
 * A fixture repository: README, English docs pages (path relative to the
 * en/ tree), translated pages per locale, arbitrary repository files, schema
 * contract file names and the community documents (present when `community`).
 */
function fixture({
  readme = "# fixture\n\nPlain.\n",
  pages = { "index.mdx": page("Introduction", "Hello.") },
  translations = {},
  files = {},
  contracts = [],
  tools = null,
  community = false,
} = {}) {
  const root = mkdtempSync(join(PARENT, "root-"));
  const write = (rel, body) => {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  write(README, readme);
  for (const [rel, body] of Object.entries(pages)) write(`${DOCS_DIR}/en/${rel}`, body);
  for (const [locale, rels] of Object.entries(translations)) {
    for (const rel of rels)
      write(`${DOCS_DIR}/${locale}/${rel}`, page(`${locale} ${rel}`, "Übersetzt."));
  }
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  mkdirSync(join(root, "packages/schema/contracts"), { recursive: true });
  for (const name of contracts) {
    const [contract, version] = name.split(".");
    const $id = `${DOCS_ORIGIN}/schema/${contract}/${version.slice(1)}`;
    write(`packages/schema/contracts/${name}`, JSON.stringify({ $id }));
  }
  if (tools !== null) {
    mkdirSync(join(root, "packages/mcp/contracts/tools"), { recursive: true });
    for (const [name, body] of Object.entries(tools)) {
      write(`packages/mcp/contracts/tools/${name}`, `${JSON.stringify(body, null, 2)}\n`);
    }
  }
  if (community) {
    for (const rel of [
      ".github/CONTRIBUTING.md",
      ".github/GOVERNANCE.md",
      ".github/CODE_OF_CONDUCT.md",
      ".github/SECURITY.md",
      "docs/decisions/README.md",
    ]) {
      write(rel, `# Title of ${rel}\n\nBody.\n`);
    }
  }
  return root;
}

// Fixtures name their side of the repository constant themselves (private
// unless a test says otherwise), so the committed value never moves them; only
// the `main` test reads the committed constant.
const outputsOf = (root, options) => {
  const result = generate(root, { publicRepo: false, ...options });
  return {
    ...result,
    index: result.outputs.get("apps/web/public/llms.txt"),
    full: result.outputs.get("apps/web/public/llms-full.txt"),
  };
};

const hosts = (text) =>
  [...new Set(collectReferences(text, { mdx: false }).map((r) => new URL(r.url).host))].sort();

const refusalsOf = (root, options) => {
  try {
    generate(root, { publicRepo: false, ...options });
  } catch (error) {
    assert.ok(error instanceof LlmsRefusal, error.message);
    return error.refusals;
  }
  assert.fail("expected a refusal");
};

// --- readers (A5, A6, A7) ---------------------------------------------------------

test("frontmatter is read by yaml: quoted colons and multi-line scalars survive", () => {
  const doc = readDocument(
    '---\ntitle: "Staff SSO: Google / SAML"\ndescription: >\n  First line\n  second line\n---\n\n# H\n',
    { mdx: true },
  );
  assert.equal(doc.meta.title, "Staff SSO: Google / SAML");
  assert.equal(doc.meta.description, "First line second line\n");
  assert.equal(doc.bodyStart, doc.source.indexOf("\n\n# H"));
});

test("headings get GitHub's ids, duplicates numbered, code spans included", () => {
  const doc = readDocument("# A `b`\n\n## Get started\n\n## Get started\n", { mdx: false });
  assert.deepEqual(
    doc.headings.map((h) => h.slug),
    ["a-b", "get-started", "get-started-1"],
  );
});

test("a README's HTML picture is read by parse5: srcset and src are references", () => {
  const readme =
    '<p align="center">\n  <picture>\n    <source srcset="docs/brand/dark.svg 2x, docs/brand/dark1.svg">\n' +
    '    <img src="docs/brand/light.svg" alt="Alt text">\n  </picture>\n</p>\n\n# t\n';
  assert.deepEqual(
    collectReferences(readme, { mdx: false }).map((r) => [r.kind, r.url]),
    [
      ["image", "docs/brand/dark.svg"],
      ["image", "docs/brand/dark1.svg"],
      ["image", "docs/brand/light.svg"],
    ],
  );
});

// --- README resolution, both states (A3, A1) --------------------------------------

const README_FORMS =
  '<p align="center"><picture><source srcset="docs/brand/dark.svg"><img src="docs/brand/light.svg" alt="Banner alt"></picture></p>\n\n' +
  "# fixture\n\n" +
  "Read [the guide](docs/guide.md) and [connect](packages/mcp/README.md#connect-an-ai-client), " +
  "see [Architecture](#architecture), the [package map](packages) and [the site](https://example.com/x).\n\n" +
  "![Screenshot alt](docs/images/shot.png)\n\n" +
  `Issues at [GitHub](${REPOSITORY_URL}/issues); the [README table](${REPOSITORY_URL}/blob/main/README.md#architecture).\n\n` +
  "## Architecture\n\nTable.\n";
const README_FILES = {
  "docs/guide.md": "# Guide\n",
  "packages/mcp/README.md": "# mcp\n\n## Connect an AI client\n",
  "packages/x.txt": "x",
  "docs/brand/dark.svg": "<svg/>",
  "docs/brand/light.svg": "<svg/>",
  "docs/images/shot.png": "png",
};

test("private repository: README paths become plain code spans, images their alt, fragments the word", () => {
  const { full } = outputsOf(fixture({ readme: README_FORMS, files: README_FILES }), {
    publicRepo: false,
  });
  const body = full.slice(full.indexOf("Banner alt"), full.indexOf("<!-- ===== apps"));
  assert.equal(
    body,
    "Banner alt\n\n# fixture\n\n" +
      "Read the guide (`docs/guide.md`) and connect (`packages/mcp/README.md#connect-an-ai-client`), " +
      "see Architecture, the package map (`packages`) and [the site](https://example.com/x).\n\n" +
      "Screenshot alt\n\n" +
      `Issues at GitHub (\`${REPOSITORY_URL}/issues\`); the README table (\`README.md#architecture\`).\n\n` +
      "## Architecture\n\nTable.\n\n",
  );
});

test("public repository: README paths become blob, tree and raw URLs, HTML attributes rewritten in place", () => {
  const { full } = outputsOf(
    fixture({ readme: README_FORMS, files: README_FILES, community: true }),
    { publicRepo: true },
  );
  const body = full.slice(full.indexOf("<p "), full.indexOf("<!-- ===== apps"));
  const blob = `${REPOSITORY_URL}/blob/main`;
  const raw = "https://raw.githubusercontent.com/matchwire/matchwire/main";
  assert.equal(
    body,
    `<p align="center"><picture><source srcset="${raw}/docs/brand/dark.svg"><img src="${raw}/docs/brand/light.svg" alt="Banner alt"></picture></p>\n\n` +
      "# fixture\n\n" +
      `Read [the guide](${blob}/docs/guide.md) and [connect](${blob}/packages/mcp/README.md#connect-an-ai-client), ` +
      `see [Architecture](${blob}/README.md#architecture), the [package map](${REPOSITORY_URL}/tree/main/packages) and [the site](https://example.com/x).\n\n` +
      `![Screenshot alt](${raw}/docs/images/shot.png)\n\n` +
      `Issues at [GitHub](${REPOSITORY_URL}/issues); the [README table](${blob}/README.md#architecture).\n\n` +
      "## Architecture\n\nTable.\n\n",
  );
});

test("index hosts: help, docs and app origins only while private; GitHub joins once public", () => {
  const root = fixture({ contracts: ["job-posting.v1.schema.json"], community: true });
  assert.deepEqual(hosts(outputsOf(root, { publicRepo: false }).index), [
    "app.matchwire.ai",
    "matchwire.ai",
    "matchwire.dev",
  ]);
  assert.deepEqual(hosts(outputsOf(root, { publicRepo: true }).index), [
    "app.matchwire.ai",
    "github.com",
    "matchwire.ai",
    "matchwire.dev",
  ]);
});

// --- README refusals ------------------------------------------------------------------

for (const [name, readme, reason] of [
  ["a missing file", "# t\n\n[x](docs/nope.md)\n", "no such file in the repository: docs/nope.md"],
  [
    "a root-relative path",
    "# t\n\n[x](/docs/guide.md)\n",
    "root-relative path in a repository document",
  ],
  ["a path escaping the root", "# t\n\n[x](../other.md)\n", "path escapes the repository"],
  [
    "a fragment the target lacks",
    "# t\n\n[x](docs/guide.md#nope)\n",
    "no heading #nope in docs/guide.md",
  ],
  [
    "a fragment on a non-Markdown file",
    "# t\n\n[x](packages/x.txt#a)\n",
    "#a on a non-Markdown target packages/x.txt",
  ],
  [
    "a same-document fragment with no heading",
    "# t\n\n[x](#nope)\n",
    "no heading #nope in README.md",
  ],
  [
    "a repository URL to a missing file",
    `# t\n\n[x](${REPOSITORY_URL}/blob/main/nope.md)\n`,
    "no such file in the repository: nope.md",
  ],
]) {
  test(`README refusal: ${name}`, () => {
    const refusals = refusalsOf(fixture({ readme, files: README_FILES }));
    assert.deepEqual(
      refusals.map((r) => [r.file, r.line, r.reason]),
      [[README, 3, reason]],
    );
  });
}

test("README refusal: an image inside a link, inline HTML, an HTML element off the ledger", () => {
  const cases = [
    [
      "# t\n\n[![Alt](docs/images/shot.png)](docs/guide.md)\n",
      "image inside a link is not in the link ledger",
      "docs/images/shot.png",
    ],
    [
      '# t\n\nSee <a href="docs/guide.md">the guide</a> now.\n',
      "inline HTML reference: only a block-level HTML element is rewritten",
      "docs/guide.md",
    ],
    [
      '# t\n\n<video src="docs/demo.mp4"></video>\n',
      "<video src> is not in the HTML ledger (a[href], img[src], source[srcset])",
      "docs/demo.mp4",
    ],
    [
      '# t\n\n<p><img src="docs/brand/light.svg" alt="a"><object data="docs/x.pdf"></object></p>\n',
      "<object data> is not in the HTML ledger (a[href], img[src], source[srcset])",
      "docs/x.pdf",
    ],
    [
      '# t\n\n<blockquote cite="docs/x.md">q</blockquote>\n',
      "<blockquote cite> is not in the HTML ledger (a[href], img[src], source[srcset])",
      "docs/x.md",
    ],
    [
      '# t\n\n<svg><use xlink:href="docs/x.svg#i"/></svg>\n',
      "<use xlink:href> is not in the HTML ledger (a[href], img[src], source[srcset])",
      "docs/x.svg#i",
    ],
  ];
  const multiLine =
    '# t\n\n- <details>\n  <summary>s</summary>\n  <a href="docs/guide.md">g</a>\n  </details>\n';
  const prefixed = refusalsOf(
    fixture({ readme: multiLine, files: README_FILES, community: true }),
    {
      publicRepo: true,
    },
  );
  assert.deepEqual(
    prefixed.map((r) => [r.line, r.reason]),
    [
      [
        3,
        "container prefix on continuation lines: only a one-line HTML block inside a list, quote or footnote is rewritten",
      ],
    ],
  );
  const { full: collapsed } = outputsOf(fixture({ readme: multiLine, files: README_FILES }));
  assert.ok(collapsed.includes("- s g (`docs/guide.md`)\n"));
  for (const [readme, reason, reference] of cases) {
    const refusals = refusalsOf(fixture({ readme, files: README_FILES }));
    assert.deepEqual(
      refusals.map((r) => [r.line, r.reason, r.reference]),
      [[3, reason, reference]],
      readme,
    );
  }
  const { full } = outputsOf(
    fixture({ readme: '# t\n\nSee <a href="https://example.com/">it</a> now.\n' }),
  );
  assert.ok(full.includes('See <a href="https://example.com/">it</a> now.'));
});

test("an HTML attribute with an entity resolves on the decoded value and is replaced on its raw bytes", () => {
  const readme =
    '# t\n\n<p><img src="docs/a&amp;b.svg" alt="x"><a href="https://example.com/?a=1&amp;b=2">e</a></p>\n';
  const files = { "docs/a&b.svg": "<svg/>" };
  const { full } = outputsOf(fixture({ readme, files, community: true }), { publicRepo: true });
  assert.ok(
    full.includes(
      '<p><img src="https://raw.githubusercontent.com/matchwire/matchwire/main/docs/a&amp;b.svg" alt="x"><a href="https://example.com/?a=1&amp;b=2">e</a></p>',
    ),
  );
  const { full: quoted } = outputsOf(
    fixture({
      readme: "# t\n\n<p><img src='docs/it&#39;s.svg' alt=\"y\"></p>\n",
      files: { "docs/it's.svg": "<svg/>" },
      community: true,
    }),
    { publicRepo: true },
  );
  assert.ok(
    quoted.includes(
      "<p><img src='https://raw.githubusercontent.com/matchwire/matchwire/main/docs/it&#39;s.svg' alt=\"y\"></p>",
    ),
  );
  const { full: unlinked } = outputsOf(fixture({ readme, files }), { publicRepo: false });
  assert.ok(unlinked.includes("x e\n"));
});

test("a badge (image inside a link) stays when the image is absolute; block HTML inside a list or quote is rewritten", () => {
  const readme =
    "# t\n\n[![CI](https://img.example/ci.svg)](docs/guide.md)\n\n" +
    '- <img src="docs/brand/light.svg" alt="in a list">\n\n' +
    '> <img src="docs/brand/light.svg" alt="in a quote">\n';
  const { full: unlinkedFull } = outputsOf(fixture({ readme, files: README_FILES }), {
    publicRepo: false,
  });
  assert.ok(unlinkedFull.includes("![CI](https://img.example/ci.svg) (`docs/guide.md`)\n"));
  assert.ok(unlinkedFull.includes("- in a list\n"));
  assert.ok(unlinkedFull.includes("> in a quote\n"));
  const { full: publicFull } = outputsOf(
    fixture({ readme, files: README_FILES, community: true }),
    {
      publicRepo: true,
    },
  );
  assert.ok(
    publicFull.includes(
      "[![CI](https://img.example/ci.svg)](https://github.com/matchwire/matchwire/blob/main/docs/guide.md)\n",
    ),
  );
});

test("README refusal: a reference-style link or image and its definition are both refused", () => {
  const refusals = refusalsOf(
    fixture({
      readme: "# t\n\n[x][id]\n\n![y][img]\n\n[id]: docs/guide.md\n\n[img]: docs/images/shot.png\n",
      files: README_FILES,
    }),
  );
  assert.deepEqual(
    refusals.map((r) => [r.file, r.line, r.reason]),
    [
      [README, 3, "reference-style linkReference is not in the link ledger"],
      [README, 5, "reference-style imageReference is not in the link ledger"],
      [README, 7, "reference-style definition is not in the link ledger"],
      [README, 9, "reference-style definition is not in the link ledger"],
    ],
  );
});

// --- docs page resolution (A4) --------------------------------------------------------

test("docs pages: /docs/<slug>, fragments and static artifacts resolve to the docs origin", () => {
  const root = fixture({
    pages: {
      "index.mdx": page(
        "Introduction",
        "See [FAQ](/docs/faq#why), [events](/docs/faq#event-catalog), [tools](/mcp-tools.json), [home](/docs) and [self](#top).\n\n## Top",
      ),
      "faq.mdx": page("FAQ", "## Why\n\n<Catalog />"),
    },
  });
  const components = {
    Catalog: { anchors: () => ["event-catalog"], expand: () => "expanded catalog" },
  };
  const { full } = outputsOf(root, { components });
  assert.ok(full.includes(`[FAQ](${DOCS_ORIGIN}/docs/faq#why)`));
  assert.ok(full.includes(`[events](${DOCS_ORIGIN}/docs/faq#event-catalog)`));
  assert.ok(full.includes(`[tools](${DOCS_ORIGIN}/mcp-tools.json)`));
  assert.ok(full.includes(`[home](${DOCS_ORIGIN}/docs)`));
  assert.ok(full.includes(`[self](${DOCS_ORIGIN}/docs#top)`));
  assert.ok(full.includes("## Why\n\nexpanded catalog\n"));
});

for (const [name, body, reason] of [
  ["an unknown slug", "[x](/docs/nope)", "no English docs page for /docs/nope"],
  [
    "a fragment the page lacks",
    "[x](/docs/faq#nope)",
    "no heading #nope in apps/docs/content/docs/en/faq.mdx",
  ],
  ["a fragment on a static artifact", "[x](/mcp-tools.json#tools)", "#tools on a static artifact"],
  [
    "a relative path",
    "[x](./faq.mdx)",
    "path is neither /docs/<slug> nor a served static artifact",
  ],
  [
    "an unknown root-relative path",
    "[x](/not-served.json)",
    "path is neither /docs/<slug> nor a served static artifact",
  ],
  ["an image", "![x](/images/x.png)", "docs page image is not in the ledger"],
]) {
  test(`docs refusal: ${name}`, () => {
    const refusals = refusalsOf(
      fixture({ pages: { "index.mdx": page("Intro", body), "faq.mdx": page("FAQ", "## Why") } }),
    );
    assert.deepEqual(
      refusals.map((r) => [r.file, r.line, r.reason]),
      [[`${DOCS_DIR}/en/index.mdx`, 6, reason]],
    );
  });
}

// --- MDX structure (A18, A19) -------------------------------------------------------------

for (const [name, body, reason] of [
  ["an unknown component", "<Unknown />", "MDX element <Unknown> has no expander"],
  ["an ESM import", 'import x from "y"', "MDX mdxjsEsm has no expander"],
  ["a flow expression", "{1 + 1}", "MDX mdxFlowExpression has no expander"],
  ["an inline expression", "Value {x} here", "MDX mdxTextExpression has no expander"],
]) {
  test(`MDX refusal: ${name}`, () => {
    const refusals = refusalsOf(fixture({ pages: { "index.mdx": page("Intro", body) } }));
    assert.deepEqual(
      refusals.map((r) => [r.file, r.line, r.reason]),
      [[`${DOCS_DIR}/en/index.mdx`, 6, reason]],
    );
  });
}

// --- input set and translations (A8, A9) ---------------------------------------------------

test("adding or removing an English page changes both the index and the full text", () => {
  const before = outputsOf(fixture());
  const root = fixture({
    pages: {
      "index.mdx": page("Introduction", "Hello."),
      "guide/index.mdx": page("Guide", "Body."),
    },
  });
  const after = outputsOf(root);
  assert.ok(
    !before.index.includes("/docs/guide") &&
      after.index.includes(`[Guide](${DOCS_ORIGIN}/docs/guide)`),
  );
  assert.ok(
    !before.full.includes("# Guide") &&
      after.full.includes(
        `<!-- ===== ${DOCS_DIR}/en/guide/index.mdx ===== -->\n\n**Distribution manual for independent markets.**\n\n# Guide\n\n> About Guide\n\nBody.\n`,
      ),
  );
  rmSync(join(root, `${DOCS_DIR}/en/guide`), { recursive: true });
  assert.deepEqual([...outputsOf(root).outputs.values()], [before.index, before.full]);
});

test("a translation is listed only when the same page exists in that locale", () => {
  const { index } = outputsOf(
    fixture({
      pages: {
        "index.mdx": page("Introduction", "Hi."),
        "faq.mdx": page("FAQ", "Q."),
        "guide/index.mdx": page("Guide", "G."),
        "guide/setup.mdx": page("Setup", "S."),
        "sso.mdx": page("SSO", "O."),
      },
      translations: {
        ja: ["index.mdx", "faq.mdx", "guide/index.mdx", "guide/setup.mdx"],
        "zh-Hans": ["faq.mdx"],
        "zh-Hant": ["faq.mdx"],
      },
    }),
  );
  assert.ok(
    index.includes(
      `- [FAQ](${DOCS_ORIGIN}/docs/faq): About FAQ — ja: ${DOCS_ORIGIN}/ja/docs/faq, zh-Hans: ${DOCS_ORIGIN}/zh-Hans/docs/faq, zh-Hant: ${DOCS_ORIGIN}/zh-Hant/docs/faq\n`,
    ),
  );
  assert.ok(
    index.includes(
      `- [Guide](${DOCS_ORIGIN}/docs/guide): About Guide — ja: ${DOCS_ORIGIN}/ja/docs/guide\n`,
    ),
  );
  assert.ok(
    index.includes(
      `- [Setup](${DOCS_ORIGIN}/docs/guide/setup): About Setup — ja: ${DOCS_ORIGIN}/ja/docs/guide/setup\n`,
    ),
  );
  assert.ok(
    index.includes(
      `- [Introduction](${DOCS_ORIGIN}/docs): About Introduction — ja: ${DOCS_ORIGIN}/ja/docs\n`,
    ),
  );
  assert.ok(index.includes(`- [SSO](${DOCS_ORIGIN}/docs/sso): About SSO\n`));
});

test("the English reference links every major in numeric order", () => {
  const root = fixture({
    pages: { "mcp.mdx": page("Tools", "<SchemaReference />") },
    contracts: ["job.v10.schema.json", "job.v2.schema.json"],
  });
  const { full, index } = outputsOf(root);
  assert.ok(
    full.includes(
      `- [job v2](${DOCS_ORIGIN}/schema/job/2)\n- [job v10](${DOCS_ORIGIN}/schema/job/10)`,
    ),
  );
  assert.ok(index.includes("job schema v10"));
});

test("index shape: README line, reference lines per contract's highest major, Optional only when public", () => {
  const root = fixture({
    contracts: [
      "job-posting.v1.schema.json",
      "job-posting.v3.schema.json",
      "candidacy.v2.schema.json",
    ],
    community: true,
  });
  const privateIndex = outputsOf(root, { publicRepo: false }).index;
  assert.ok(privateIndex.includes(`- [fixture](${APP_ORIGIN}/llms-full.txt): Project overview`));
  assert.ok(privateIndex.includes(`- [candidacy schema v2](${DOCS_ORIGIN}/schema/candidacy/2)`));
  assert.ok(
    privateIndex.includes(`- [job-posting schema v3](${DOCS_ORIGIN}/schema/job-posting/3)`),
  );
  assert.ok(
    !privateIndex.includes("/schema/job-posting/1") && !privateIndex.includes("## Optional"),
  );
  const publicIndex = outputsOf(root, { publicRepo: true }).index;
  assert.ok(
    publicIndex.includes(`- [fixture](${REPOSITORY_URL}/blob/main/README.md): Project overview`),
  );
  const blob = `${REPOSITORY_URL}/blob/main`;
  assert.ok(
    publicIndex.endsWith(
      "## Optional\n\n" +
        `- [Title of .github/CONTRIBUTING.md](${blob}/.github/CONTRIBUTING.md): How to contribute\n` +
        `- [Title of .github/GOVERNANCE.md](${blob}/.github/GOVERNANCE.md): Project governance\n` +
        `- [Title of .github/CODE_OF_CONDUCT.md](${blob}/.github/CODE_OF_CONDUCT.md): Code of conduct\n` +
        `- [Title of .github/SECURITY.md](${blob}/.github/SECURITY.md): Security policy\n` +
        `- [Title of docs/decisions/README.md](${blob}/docs/decisions/README.md): Architecture decision records (engineering, not product docs)\n`,
    ),
  );
});

test("a page linking the MCP page's fragment does not double the detected set", () => {
  const { detected } = outputsOf(
    fixture({
      pages: {
        "index.mdx": page(
          "Intro",
          "[cat](/docs/faq#event-catalog) and [again](/docs/faq#event-catalog)",
        ),
        "faq.mdx": page("FAQ", "<Catalog />"),
      },
    }),
    { components: { Catalog: { anchors: () => ["event-catalog"], expand: () => "x" } } },
  );
  assert.deepEqual(detected, [[`${DOCS_DIR}/en/faq.mdx`, "Catalog"]]);
});

// --- input ⇄ output reference identity (A13) ---------------------------------------------

function corpusReferences({ index, full }) {
  const start = full.indexOf("<!-- ===== README.md");
  assert.ok(start > 0);
  const indexUrls = collectReferences(index, { mdx: false }).map((r) => r.url);
  const end = indexUrls.indexOf(`${APP_ORIGIN}/llms-full.txt`);
  assert.ok(end > 0);
  assert.deepEqual(
    collectReferences(full.slice(0, start), { mdx: false }).map((r) => r.url),
    indexUrls.slice(0, end),
  );
  return collectReferences(full.slice(start), { mdx: false });
}

test("public: every input reference maps to one output reference, same count and order", () => {
  const root = fixture({
    readme: README_FORMS,
    files: README_FILES,
    pages: {
      "index.mdx": page("Intro", "[FAQ](/docs/faq) and [site](https://example.com/)."),
      "faq.mdx": page("FAQ", "Q."),
    },
    community: true,
  });
  const result = outputsOf(root, { publicRepo: true });
  const { records } = result;
  const output = corpusReferences(result);
  assert.equal(output.length, records.length);
  for (const [i, record] of records.entries()) {
    assert.equal(output[i].url, record.url, `#${i}`);
    assert.equal(output[i].kind, record.kind, `#${i}`);
  }
});

test("private: the output references are the input's minus the unlinked repository paths, in order", () => {
  const root = fixture({
    readme: README_FORMS,
    files: README_FILES,
    pages: {
      "index.mdx": page("Intro", "[FAQ](/docs/faq) and [site](https://example.com/)."),
      "faq.mdx": page("FAQ", "Q."),
    },
    community: true,
  });
  const result = outputsOf(root, { publicRepo: false });
  const { records } = result;
  const expected = records.filter((r) => r.action !== "unlink").map((r) => r.url);
  assert.equal(records.filter((r) => r.action === "unlink").length, 9);
  assert.deepEqual(
    corpusReferences(result).map((r) => r.url),
    expected,
  );
});

// --- CLI contract -------------------------------------------------------------------------

test("main: writes, then --check is 0; a hand edit makes --check 1; bad usage is 1", () => {
  // main() runs on the committed constant, whose public side reads the community documents.
  const root = fixture({ community: true });
  const stderr = [];
  const original = console.error;
  console.error = (line) => stderr.push(line);
  try {
    assert.equal(main([], root), 0);
    assert.equal(main(["--check"], root), 0);
    writeFileSync(join(root, "apps/web/public/llms.txt"), "tampered\n");
    assert.equal(main(["--check"], root), 1);
    assert.match(stderr.join("\n"), /stale or hand-edited: apps\/web\/public\/llms\.txt/);
    assert.equal(main(["--nope"], root), 1);
    writeFileSync(join(root, README), "# t\n\n[x](docs/nope.md)\n");
    assert.equal(main([], root), 1);
    assert.match(stderr.join("\n"), /README\.md:3 no such file in the repository: docs\/nope\.md/);
  } finally {
    console.error = original;
  }
});

// --- <McpToolReference /> (A16, A17, A20, A21, A22) --------------------------------------

const tool = (name, description, readOnly, title = `Title of ${name}`) => ({
  name,
  title,
  description,
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
  annotations: readOnly ? { readOnlyHint: true } : {},
});
const THREE_TOOLS = {
  "get_b.v1.json": tool("get_b", "Reads b.", true),
  "get_a.v2.json": tool("get_a", "Reads a.\n", true),
  "save_c.v1.json": tool("save_c", "Writes c.", false),
};
const MCP_PAGE = { "mcp.mdx": page("MCP tools", "Intro.\n\n<McpToolReference />") };

test("the element expands to name, title, description and rendered entry per tool, read then write, no schemas", () => {
  const { full } = outputsOf(fixture({ pages: MCP_PAGE, tools: THREE_TOOLS }));
  const body = full.slice(full.indexOf("Intro."));
  assert.equal(
    body,
    "Intro.\n\n" +
      "The tools below are the contract pinned from the server's `tools/list`: each tool's name, title and description. " +
      `Every tool's input schema, output schema and annotations are in the JSON artifact at ${DOCS_ORIGIN}/mcp-tools.json, and the rendered reference is ${DOCS_ORIGIN}/docs/mcp.\n\n` +
      "## Read tools (2)\n\n" +
      `### get_a\n\nTitle of get_a\n\nReads a.\n\nRendered entry: ${DOCS_ORIGIN}/docs/mcp/get_a\n\n` +
      `### get_b\n\nTitle of get_b\n\nReads b.\n\nRendered entry: ${DOCS_ORIGIN}/docs/mcp/get_b\n\n` +
      "## Write tools (1)\n\n" +
      `### save_c\n\nTitle of save_c\n\nWrites c.\n\nRendered entry: ${DOCS_ORIGIN}/docs/mcp/save_c\n\n` +
      "This list is the static contract, not a connection. Which of these tools a connected AI can actually call is decided by the door it entered — `/mcp` for a person, `/mcp/org` for an organization's staff — and by what that person authorized (the OAuth consent screen and the connection settings) or, on the organization side, by the connected staff member's own authority. A tool listed here is not one every connection can use, and a list that matches the JSON artifact is not evidence that a connection works.\n\n",
  );
  assert.ok(!full.includes("inputSchema"));
});

test("the element's anchors resolve fragments: the two groups and every tool name", () => {
  const { full } = outputsOf(
    fixture({
      pages: {
        ...MCP_PAGE,
        "index.mdx": page(
          "Intro",
          "[reads](/docs/mcp#read-tools), [writes](/docs/mcp#write-tools), [a](/docs/mcp#get_a)",
        ),
      },
      tools: THREE_TOOLS,
    }),
  );
  assert.ok(
    full.includes(
      `[reads](${DOCS_ORIGIN}/docs/mcp#read-tools), [writes](${DOCS_ORIGIN}/docs/mcp#write-tools), [a](${DOCS_ORIGIN}/docs/mcp#get_a)`,
    ),
  );
  const refusals = refusalsOf(
    fixture({
      pages: { ...MCP_PAGE, "index.mdx": page("Intro", "[x](/docs/mcp#get_z)") },
      tools: THREE_TOOLS,
    }),
  );
  assert.deepEqual(
    refusals.map((r) => r.reason),
    ["no heading #get_z in apps/docs/content/docs/en/mcp.mdx"],
  );
});

test("a snapshot with a seventh key or a name unlike its file is refused, as the docs sync refuses it", () => {
  const seven = refusalsOf(
    fixture({
      pages: MCP_PAGE,
      tools: { "get_a.v1.json": { ...tool("get_a", "x", true), extra: 1 } },
    }),
  );
  assert.deepEqual(
    seven.map((r) => [r.file, r.reason]),
    [
      [
        "packages/mcp/contracts/tools/get_a.v1.json",
        "unexpected snapshot shape (keys: name, title, description, inputSchema, outputSchema, annotations, extra)",
      ],
    ],
  );
  const renamed = refusalsOf(
    fixture({ pages: MCP_PAGE, tools: { "get_a.v1.json": tool("get_b", "x", true) } }),
  );
  assert.deepEqual(
    renamed.map((r) => [r.file, r.reason]),
    [["packages/mcp/contracts/tools/get_a.v1.json", 'snapshot name "get_b" != file name']],
  );
});

test("adding, removing or re-describing a tool contract changes the full text", () => {
  const base = outputsOf(fixture({ pages: MCP_PAGE, tools: THREE_TOOLS })).full;
  const added = outputsOf(
    fixture({
      pages: MCP_PAGE,
      tools: { ...THREE_TOOLS, "get_d.v1.json": tool("get_d", "Reads d.", true) },
    }),
  ).full;
  assert.ok(
    added.includes("## Read tools (3)\n") &&
      added.includes("### get_d\n") &&
      !base.includes("### get_d\n"),
  );
  const { "save_c.v1.json": _removed, ...rest } = THREE_TOOLS;
  const removed = outputsOf(fixture({ pages: MCP_PAGE, tools: rest })).full;
  assert.ok(removed.includes("## Write tools (0)\n") && !removed.includes("### save_c\n"));
  const redescribed = outputsOf(
    fixture({
      pages: MCP_PAGE,
      tools: { ...THREE_TOOLS, "get_b.v1.json": tool("get_b", "Reads b, differently.", true) },
    }),
  ).full;
  assert.ok(
    redescribed.includes("Reads b, differently.") && !base.includes("Reads b, differently."),
  );
});

test("the real tree's read/write split is the /docs/mcp page model's own, and both groups are non-empty", () => {
  const model = readMcpTools(REPO_ROOT);
  const dir = join(REPO_ROOT, "packages/mcp/contracts/tools");
  const raw = readdirSync(dir)
    .filter((f) => /\.v\d+\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  const expected = buildMcpPageModel(raw);
  assert.ok(expected.read.length > 0 && expected.write.length > 0);
  assert.deepEqual(
    model.read.map((t) => t.name),
    expected.read.map((t) => t.name),
  );
  assert.deepEqual(
    model.write.map((t) => t.name),
    expected.write.map((t) => t.name),
  );
  const { full } = outputsOf(REPO_ROOT);
  assert.ok(full.includes(`## Read tools (${expected.read.length})\n`));
  assert.ok(full.includes(`## Write tools (${expected.write.length})\n`));
  assert.ok(full.includes("This list is the static contract, not a connection."));
  assert.ok(!full.includes("inputSchema"));
});
