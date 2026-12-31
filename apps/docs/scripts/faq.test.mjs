import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// Locale-matrix content contract for the product FAQ. Every locale reads
// the same catalog-key identity; a UI rename therefore requires an intentional
// update to every shipped FAQ rather than silently leaving one locale behind.

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTENT = join(HERE, "..", "content", "docs");
const WEB_LOCALES = join(HERE, "..", "..", "web", "app", "locales");

function stripFrontmatter(text) {
  const match = text.match(/^---\n[\s\S]*?\n---\n/);
  return match ? text.slice(match[0].length) : text;
}

function headings(body) {
  return body
    .split("\n")
    .map((line) => line.match(/^(#+)\s+(.*\S)\s*$/))
    .filter(Boolean)
    .map((match) => ({ level: match[1].length, text: match[2] }));
}

const PINS = [
  ["jobs", "room.people.heading"],
  ["candidates", "pools.title"],
  ["staffDecisions", "title"],
  ["candidates", "room.propose.heading"],
  ["candidates", "room.propose.consequence"],
  ["candidates", "room.propose.cannot"],
  ["search", "job.tellInterested"],
  ["staffDecisions", "declineReason.kinds.company_unfit"],
  ["staffDecisions", "declineReason.kinds.requirements_unmet"],
  ["staffDecisions", "declineReason.kinds.timing_not_now"],
  ["staffDecisions", "declineReason.kinds.match_passed"],
  ["staffDecisions", "declineReason.noteHint"],
  ["jobs", "room.returnNote.changes.job_changed"],
  ["jobs", "room.returnNote.changes.profile_changed"],
  ["jobs", "room.returnNote.changes.released"],
  ["jobs", "room.exclusions.activeCandidacyElsewhere"],
  ["settings", "privacy.title"],
  ["settings", "privacy.refusalsHeading"],
  ["settings", "refusals.lead"],
  ["jobs", "brief.people.assigneeOnly"],
  ["jobs", "brief.people.assigneeOnlyNote"],
  ["jobs", "status.assigneeOrphaned"],
  ["jobs", "room.matches.note"],
  ["candidates", "matchScoreBand.high"],
  ["candidates", "matchScoreBand.mid"],
  ["candidates", "matchScoreBand.low"],
];

function lookup(catalog, key) {
  return key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), catalog);
}

function assertCatalogPins(locale, body, loadCatalog) {
  const catalogs = new Map();
  for (const [namespace, key] of PINS) {
    if (!catalogs.has(namespace)) catalogs.set(namespace, loadCatalog(namespace));
    const value = lookup(catalogs.get(namespace), key);
    assert.equal(typeof value, "string", `${locale}:${namespace}:${key} must be a string`);
    assert.ok(value.length > 0, `${locale}:${namespace}:${key} must not be empty`);
    assert.ok(body.includes(value), `${locale} FAQ must quote ${namespace}:${key}: ${value}`);
  }
}

const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"];

for (const locale of LOCALES) {
  const localeRoot = join(CONTENT, locale);
  const body = stripFrontmatter(readFileSync(join(localeRoot, "faq.mdx"), "utf8"));

  test(`faq ${locale}: every question is an h2 and no heading is underlined`, () => {
    assert.deepEqual(
      headings(body).filter(({ level }) => level !== 2),
      [],
    );
    assert.deepEqual(
      body.split("\n").filter((line) => /^(-+|=+)\s*$/.test(line)),
      [],
    );
  });

  test(`faq ${locale}: every shared pin is the locale's shipped catalog value verbatim`, () => {
    assertCatalogPins(locale, body, (namespace) =>
      JSON.parse(readFileSync(join(WEB_LOCALES, locale, `${namespace}.json`), "utf8")),
    );
  });
}
