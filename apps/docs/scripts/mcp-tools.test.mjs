import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { docsLocales } from "../lib/i18n.ts";
import { translateTools } from "../lib/mcp-translations.ts";
import { buildMcpPageModel, isReadTool, toolPageSlugs } from "../lib/mcp-page-model.ts";

// Gates for the MCP tool reference. The committed contract snapshots
// (packages/mcp/contracts/tools/<name>.v<major>.json) are the single source of
// truth; sync-mcp-tools.mjs aggregates them for the /docs/mcp page and the
// static /mcp-tools.json artifact.
//
// The two outputs are read here and never written: the
// pre{dev,build,typecheck,test} hooks make them, and the servers the other
// test files start are reading them while this file runs. An output that is
// missing or stale fails with the command that remakes it.

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACTS = join(DOCS, "..", "..", "packages", "mcp", "contracts", "tools");

const REMAKE = "run `pnpm --filter @matchwire/docs sync:mcp-tools`";

/** One of the two outputs, as text. */
function readGenerated(...segments) {
  try {
    return readFileSync(join(DOCS, ...segments), "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    throw new Error(`apps/docs/${segments.join("/")} is missing — ${REMAKE}`, { cause: error });
  }
}

const aggregateRaw = readGenerated("mcp-tools.json");
const { tools } = JSON.parse(aggregateRaw);
const CONTRACT_FILE = /^(?<name>.+)\.v\d+\.json$/;
const snapshotFiles = readdirSync(CONTRACTS)
  .filter((f) => CONTRACT_FILE.test(f))
  .sort();
/** Each tool's snapshot file at its current contract major. */
const snapshotFileOf = new Map(snapshotFiles.map((f) => [CONTRACT_FILE.exec(f)?.groups?.name, f]));

test("aggregate names match the snapshot file set both ways", () => {
  const snapshotNames = [...snapshotFileOf.keys()];
  const aggregateNames = tools.map((t) => t.name);
  assert.deepEqual(
    [...aggregateNames].sort(),
    snapshotNames,
    `aggregate ⇔ snapshot set mismatch (missing or orphan tool) — ${REMAKE}`,
  );
});

test("aggregate is sorted by name ascending", () => {
  const names = tools.map((t) => t.name);
  assert.deepEqual(names, [...names].sort());
});

test("every aggregate entry deep-equals its source snapshot with all six fields", () => {
  for (const tool of tools) {
    const file = snapshotFileOf.get(tool.name);
    assert.ok(file, `${tool.name}: no snapshot file`);
    const snapshot = JSON.parse(readFileSync(join(CONTRACTS, file), "utf8"));
    assert.deepEqual(
      tool,
      snapshot,
      `${tool.name}: aggregate entry drifted from its snapshot — ${REMAKE}`,
    );
    assert.deepEqual(
      Object.keys(tool).sort(),
      ["annotations", "description", "inputSchema", "name", "outputSchema", "title"],
      `${tool.name}: entry must carry exactly the six wire-surface fields`,
    );
  }
});

test("public/mcp-tools.json is byte-identical to the aggregate", () => {
  assert.equal(
    readGenerated("public", "mcp-tools.json"),
    aggregateRaw,
    `the two outputs differ — ${REMAKE}`,
  );
});

test("catalogs cover the aggregate and identify the language and tool on failure", () => {
  for (const locale of ["ja", "zh-Hans", "zh-Hant"]) {
    const catalog = JSON.parse(
      readFileSync(join(DOCS, "lib/translations", `mcp-${locale}.json`), "utf8"),
    );
    const translated = translateTools(locale, tools, catalog);
    assert.deepEqual(
      translated.map((t) => t.name),
      tools.map((t) => t.name),
    );
    const [first, ...rest] = tools;
    const name = first.name;
    const diagnostic = new RegExp(`${locale}/${name}`);
    const { [name]: entry, ...missing } = catalog;
    assert.throws(() => translateTools(locale, tools, missing), diagnostic);
    assert.throws(() => translateTools(locale, rest, catalog), diagnostic);
    assert.throws(
      () => translateTools(locale, [{ ...first, description: "Updated." }, ...rest], catalog),
      diagnostic,
    );
    for (const field of ["title", "description"])
      for (const value of [" ", first[field]]) {
        assert.throws(
          () => translateTools(locale, tools, { ...catalog, [name]: { ...entry, [field]: value } }),
          diagnostic,
        );
      }
  }
});

test("page model partitions every tool by readOnlyHint without dropping any", () => {
  const model = buildMcpPageModel(tools);
  assert.equal(model.read.length + model.write.length, tools.length);
  for (const tool of model.read) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} misfiled as read`);
  }
  for (const tool of model.write) {
    assert.notEqual(tool.annotations?.readOnlyHint, true, `${tool.name} misfiled as write`);
  }
  // Both groups exist in the real registry and stay name-sorted.
  assert.ok(model.read.length > 0, "no read tools — registry shape changed?");
  assert.ok(model.write.length > 0, "no write tools — registry shape changed?");
  for (const group of [model.read, model.write]) {
    assert.deepEqual(
      group.map((t) => t.name),
      group.map((t) => t.name).sort(),
    );
  }
});

test("unknown annotation shapes classify without throwing", () => {
  const weird = [
    { name: "no_annotations" },
    { name: "null_annotations", annotations: null },
    { name: "string_annotations", annotations: "read-only" },
    { name: "array_annotations", annotations: [true] },
    { name: "stringy_hint", annotations: { readOnlyHint: "true" } },
    { name: "false_hint", annotations: { readOnlyHint: false } },
    { name: "true_hint", annotations: { readOnlyHint: true } },
  ];
  const model = buildMcpPageModel(weird);
  assert.deepEqual(
    model.read.map((t) => t.name),
    ["true_hint"],
  );
  assert.equal(model.read.length + model.write.length, weird.length);
  assert.equal(isReadTool({ name: "x", annotations: { readOnlyHint: true } }), true);
  assert.equal(isReadTool({ name: "x" }), false);
});

test("committed mcp.mdx hardcodes no registry tool name in any language", () => {
  for (const locale of docsLocales) {
    const mdx = readFileSync(join(DOCS, "content", "docs", locale, "mcp.mdx"), "utf8");
    // A tool like "search" can also be part of a schema name like "saved-search".
    // Treat hyphens as part of the identifier when comparing whole names.
    const offenders = tools
      .map((t) => t.name)
      .filter((name) =>
        new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(mdx),
      );
    assert.deepEqual(
      offenders,
      [],
      `${locale}/mcp.mdx must not name tools (generated body owns them): ${offenders.join(", ")}`,
    );
  }
});

// The tool pages are written out by the route that serves the manual pages
// (docs/decisions/0258), so the build must refuse a tool whose page would
// take a manual page's path, or whose name is not one URL segment.
test("every tool gets the segments of its own page, beside the manual pages", () => {
  const manual = [[], ["mcp"], ["faq"], ["connect", "claude"]];
  assert.deepEqual(
    toolPageSlugs(tools, manual),
    tools.map(({ name }) => ["mcp", name]),
  );
  assert.ok(tools.length > 100, `only ${tools.length} tools`);
  // A manual page of the same name elsewhere is no collision.
  assert.deepEqual(toolPageSlugs([{ name: "faq" }], manual), [["mcp", "faq"]]);
});

test("a tool whose page a manual page already has stops the build by name", () => {
  assert.throws(
    () => toolPageSlugs([{ name: "match" }, { name: "taken" }], [["mcp"], ["mcp", "taken"]]),
    /^Error: MCP tool taken and a manual page both claim \/docs\/mcp\/taken$/,
  );
});

test("a tool whose name is not one URL segment stops the build by name", () => {
  for (const name of ["a/b", "A", "a-b", "", "a b", "a.b", "é"])
    assert.throws(
      () => toolPageSlugs([{ name }], []),
      new RegExp(`^Error: MCP tool name is not a URL segment: ${name.replace(".", "\\.")}$`),
      name,
    );
});
