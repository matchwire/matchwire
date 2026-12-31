import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseWikidataSparqlJson, type WikidataOccupationSnapshot } from "./occupation-data";

/**
 * Offline batch: fetch every Wikidata item that carries an ESCO Occupation ID
 * (P4652) from the Wikidata Query Service, with its ja label/aliases and every
 * zh-tagged label/alias (resolved onto the canonical zh-Hans/zh-Hant sides at
 * parse time; bare `zh` is excluded), and write the COMMITTED snapshot
 * `packages/db/data/wikidata/occupations.json`. The runtime never queries
 * WDQS — same vendored posture as the ESCO CSV; the snapshot is reviewed in
 * the PR diff and merged into the per-locale vocabulary files by
 * `merge-occupations-wikidata`. Wikidata label data is CC0 1.0.
 */

const DATA_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../data");

const ENDPOINT = "https://query.wikidata.org/sparql";

// The SPARQL string escapes for the list/pair separators (see
// WDQS_ALIAS_SEPARATOR / WDQS_PAIR_SEPARATOR).
const SEPARATOR_ESCAPE = "\\" + "u001F";
const PAIR_SEPARATOR_ESCAPE = "\\" + "u001E";

const QUERY = `SELECT ?item ?escoId ?jaLabel
       (GROUP_CONCAT(DISTINCT ?jaAlt; separator="${SEPARATOR_ESCAPE}") AS ?jaAliases)
       (GROUP_CONCAT(DISTINCT ?zhLabelPair; separator="${SEPARATOR_ESCAPE}") AS ?zhLabels)
       (GROUP_CONCAT(DISTINCT ?zhAltPair; separator="${SEPARATOR_ESCAPE}") AS ?zhAliases)
WHERE {
  ?item wdt:P4652 ?escoId .
  OPTIONAL { ?item rdfs:label ?jaLabel . FILTER(LANG(?jaLabel) = "ja") }
  OPTIONAL { ?item skos:altLabel ?jaAlt . FILTER(LANG(?jaAlt) = "ja") }
  OPTIONAL {
    ?item rdfs:label ?zhLabel .
    FILTER(STRSTARTS(LANG(?zhLabel), "zh"))
    BIND(CONCAT(LANG(?zhLabel), "${PAIR_SEPARATOR_ESCAPE}", STR(?zhLabel)) AS ?zhLabelPair)
  }
  OPTIONAL {
    ?item skos:altLabel ?zhAlt .
    FILTER(STRSTARTS(LANG(?zhAlt), "zh"))
    BIND(CONCAT(LANG(?zhAlt), "${PAIR_SEPARATOR_ESCAPE}", STR(?zhAlt)) AS ?zhAltPair)
  }
}
GROUP BY ?item ?escoId ?jaLabel
ORDER BY ?escoId`;

const USAGE =
  "usage: pnpm --filter @matchwire/db fetch-occupations-wikidata -- [--out <path>]\n" +
  "Fetches the P4652 (ESCO Occupation ID) reverse index from WDQS and writes\n" +
  "the committed snapshot data/wikidata/occupations.json — review the diff.";

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  let values: { out?: string };
  try {
    ({ values } = parseArgs({ args, options: { out: { type: "string" } } }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const outPath = values.out ?? resolve(DATA_DIR, "wikidata/occupations.json");

  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/sparql-results+json",
      // WDQS etiquette requires an identifying User-Agent.
      "user-agent": "matchwire-vocabulary-fetch/1.0 (https://github.com/matchwire/matchwire)",
    },
    body: new URLSearchParams({ query: QUERY }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    throw new Error(`WDQS returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  const items = parseWikidataSparqlJson(await response.text());

  const snapshot: WikidataOccupationSnapshot = {
    fetchedAt: new Date().toISOString(),
    endpoint: ENDPOINT,
    query: QUERY,
    license: "CC0-1.0",
    items,
  };
  mkdirSync(resolve(DATA_DIR, "wikidata"), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`);

  const jaItems = items.filter((i) => i.jaLabel !== undefined || i.jaAliases.length > 0).length;
  const hansItems = items.filter(
    (i) => i.zhHansLabel !== undefined || i.zhHansAliases.length > 0,
  ).length;
  const hantItems = items.filter(
    (i) => i.zhHantLabel !== undefined || i.zhHantAliases.length > 0,
  ).length;
  console.log(
    `wrote ${items.length} P4652 items (${jaItems} ja / ${hansItems} zh-Hans / ` +
      `${hantItems} zh-Hant labels or aliases) to ${outPath} — review the diff.`,
  );
}

await main();
