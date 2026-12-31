import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";
import { isSweepTarget } from "./choke-write-coverage";
import * as receiptsModule from "./job-publication-delivery";

/**
 * The delivery receipts stand outside the product (ADR-0251): no page, route,
 * tool or choke reads them. The claim is pinned by a standing walk over every
 * application and package source, not by a search someone once ran — the
 * files that name the table or call its module are listed by identity, so a
 * new reader is red until it is argued onto this list.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * The table in both spellings, and whatever its module exports — read from
 * the module itself, so a function added there is watched from its first day.
 */
const exported = Object.keys(receiptsModule);
const RECEIPTS = new RegExp(
  `\\b(?:jobPublicationDeliveries|job_publication_deliveries|${exported.join("|")})\\b`,
);

const READERS = [
  // The table's definition, its one module and that module's re-export.
  "packages/db/src/index.ts",
  "packages/db/src/job-publication-delivery.ts",
  "packages/db/src/schema.ts",
  // The registries that classify the table.
  "packages/db/src/choke-write-coverage.ts",
  "packages/db/src/erasure-coverage.ts",
  // The consumer.
  "packages/jobs/src/publication-deliver.ts",
  // Google's destination counts its own acceptances of the day.
  "packages/jobs/src/publication-destination-google.ts",
  // The operator's status read and requeue, and the fixture the suites read receipts back with.
  "packages/jobs/src/scripts/publication-deliveries.ts",
  "packages/jobs/src/testing/publication-delivery-world.ts",
].sort();

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!GENERATED.directories.has(entry.name)) walk(path, found);
    } else if (entry.isFile() && !GENERATED.files.has(entry.name)) {
      found.push(relative(repoRoot, path).split(sep).join("/"));
    }
  }
  return found;
}

it("files naming delivery receipts match READERS, including the Google destination, operator script and fixture", () => {
  const sources = ["apps", "packages"].flatMap((layer) => walk(join(repoRoot, layer)));
  const swept = sources.filter(isSweepTarget);
  // The walk reaches the product: its public page, its sitemap and its chokes are in scope.
  for (const product of [
    "apps/web/app/routes/public-job.tsx",
    "apps/web/app/sitemap-jobs.server.ts",
    "packages/db/src/interests.ts",
    "packages/db/src/job-public-publication.ts",
    "packages/mcp/src/interest-tools.ts",
  ]) {
    expect(swept, product).toContain(product);
  }
  expect(swept.length).toBeGreaterThan(1_000);
  // The module's exports are what the walk watches; the reads and the writer are among them.
  expect(exported.length).toBeGreaterThanOrEqual(7);
  for (const name of ["listDueJobPublicationDeliveries", "recordJobPublicationDelivery"]) {
    expect(exported, name).toContain(name);
  }
  const readers = swept.filter((path) => RECEIPTS.test(readFileSync(join(repoRoot, path), "utf8")));
  expect(readers.sort()).toEqual(READERS);
});
