import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTENT = join(HERE, "..", "content", "docs", "en");
const WEB_APP = join(HERE, "..", "..", "web", "app");

// [namespace, key] of the en catalog value the guide quotes verbatim.
const PINS = [
  ["shell", "account.orgSettings"],
  ["org", "nav.auth"],
  ["org", "sso.spMetadataLabel"],
  ["org", "sso.acsLabel"],
];

// The one URL the guide tells the admin to open; `routes.ts` must still route it.
const AUTH_ROUTE = "org/auth";

function stripFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  return match ? text.slice(match[0].length) : text;
}

function lookup(catalog, key) {
  return key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), catalog);
}

// A value holding an ICU placeholder is quoted by the screen text that
// precedes its first `{` (same reading as getting-started.test.mjs).
function quotedForm(value) {
  const cut = value.indexOf("{");
  const textBeforePlaceholder = cut === -1 ? value : value.slice(0, cut);
  return textBeforePlaceholder.trimEnd();
}

function loadShippedCatalog(namespace) {
  return JSON.parse(readFileSync(join(WEB_APP, "locales", "en", `${namespace}.json`), "utf8"));
}

function pinnedValue(loadCatalog, namespace, key) {
  const value = lookup(loadCatalog(namespace), key);
  assert.equal(typeof value, "string", `en:${namespace}:${key} must be a string`);
  const quoted = quotedForm(value);
  assert.ok(quoted.length > 0, `en:${namespace}:${key} must have quotable screen text`);
  return quoted;
}

function assertCatalogPins(body, loadCatalog) {
  for (const [namespace, key] of PINS) {
    const quoted = pinnedValue(loadCatalog, namespace, key);
    assert.ok(body.includes(quoted), `sso guide must quote ${namespace}:${key}: ${quoted}`);
  }
}

const sso = stripFrontmatter(readFileSync(join(CONTENT, "sso.mdx"), "utf8"));

test("sso guide quotes the shipped en catalog value of the page, the tab and the SAML labels", () => {
  assertCatalogPins(sso, loadShippedCatalog);
});

test("sso guide names the page and its URL, and the URL is a live route", () => {
  const page = `${pinnedValue(loadShippedCatalog, "shell", "account.orgSettings")} → ${pinnedValue(loadShippedCatalog, "org", "nav.auth")}`;
  assert.ok(sso.includes(`**${page}**`), `sso guide must name ${page}`);
  assert.ok(sso.includes(`(\`/${AUTH_ROUTE}\`)`), `sso guide must point at /${AUTH_ROUTE}`);
  const routes = readFileSync(join(WEB_APP, "routes.ts"), "utf8");
  assert.match(
    routes,
    new RegExp(`^\\s*route\\("${AUTH_ROUTE}",`, "m"),
    `routes.ts must route ${AUTH_ROUTE}`,
  );
});
