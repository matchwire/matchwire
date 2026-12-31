// The patrol guide and the description of `get_patrol_digest` teach one routine.
// They once taught different ones: the tool named reads that the guide left out.
// This file holds the two texts to the same tool names, and holds every tool name
// that the guide spells to a contract. It pins names, which leave the system as a
// contract, and no wording (ADR-0264). It ends when the patrol page or the tool is
// retired, or when the page is generated from the contract.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..");
// The one directory listed here; the task's inputs hash it whole.
const CONTRACTS = join(DOCS, "..", "..", "packages", "mcp", "contracts", "tools");
const CONTENT = join(DOCS, "content", "docs");

const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"];
const ROUTINE_READS = ["get_patrol_digest", "list_notification_deliveries", "list_conversations"];

const contractFiles = readdirSync(CONTRACTS).filter((file) => /\.v\d+\.json$/.test(file));
const toolNames = new Set(contractFiles.map((file) => file.replace(/\.v\d+\.json$/, "")));

/** The description in the newest contract of the digest. */
function digestDescription() {
  const majors = contractFiles
    .map((file) => /^get_patrol_digest\.v(\d+)\.json$/.exec(file)?.[1])
    .filter((major) => major !== undefined)
    .map(Number);
  assert.ok(majors.length > 0, "no contract of get_patrol_digest");
  const newest = `get_patrol_digest.v${Math.max(...majors)}.json`;
  const { description } = JSON.parse(readFileSync(join(CONTRACTS, newest), "utf8"));
  assert.equal(typeof description, "string", `${newest} carries no description`);
  return description;
}

const pages = LOCALES.map((locale) => ({
  locale,
  text: readFileSync(join(CONTENT, locale, "connect", "patrol.mdx"), "utf8"),
}));

/** Whether `text` spells `name` as a whole name: `_` and letters around it belong to another name. */
const spells = (text, name) => new RegExp(`(?<![a-z0-9_])${name}(?![a-z0-9_])`).test(text);

/** Every code span of a page that has the form of a tool name: lowercase words joined by `_`. */
const toolShapedSpans = (text) =>
  [...text.matchAll(/`([^`\n]+)`/g)]
    .map((match) => match[1])
    .filter((span) => /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(span));

test("the description of get_patrol_digest and every locale's patrol page name the three reads", () => {
  // The description calls its own tool "this tool", so the two other reads are held in it.
  const description = digestDescription();
  for (const name of ROUTINE_READS) {
    assert.ok(toolNames.has(name), `${name} has no contract`);
    if (name !== "get_patrol_digest") {
      assert.ok(
        spells(description, name),
        `the description of get_patrol_digest must name ${name}`,
      );
    }
    for (const { locale, text } of pages) {
      assert.ok(spells(text, name), `${locale}/connect/patrol.mdx must name ${name}`);
    }
  }
});

test("every tool name a patrol page spells is the name of a contract", () => {
  for (const { locale, text } of pages) {
    const spans = toolShapedSpans(text);
    assert.ok(spans.length > 0, `${locale}/connect/patrol.mdx spells no tool name`);
    for (const span of spans) {
      assert.ok(toolNames.has(span), `${locale}/connect/patrol.mdx: \`${span}\` is no tool`);
    }
  }
});
