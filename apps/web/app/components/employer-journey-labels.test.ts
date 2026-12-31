import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { EMPLOYER_DECISION_KINDS } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  employerDecisionKindLabels,
  JOB_BOARD_GROUP_ORDER,
  jobBoardGroupLabels,
} from "./employer-journey-labels";

/**
 * This module exclusively owns five employer-decision and three board-group
 * labels, with values in `staffDecisions`. A grep guard rejects those literals
 * in implementation sources outside this module and catalogs. The eight
 * candidacy states remain exclusively in `candidacy-labels`.
 */

const t = jaTestInstance().t;

const KIND_LABELS = t
  ? EMPLOYER_DECISION_KINDS.map((kind) => employerDecisionKindLabels(t)[kind])
  : [];
const GROUP_LABELS = JOB_BOARD_GROUP_ORDER.map((group) => jobBoardGroupLabels(t)[group]);

describe("employer-journey-labels single source", () => {
  it("provides distinct catalog labels for all five decision kinds", () => {
    expect(KIND_LABELS).toHaveLength(5);
    for (const label of KIND_LABELS) expect(label.length).toBeGreaterThan(0);
    expect(new Set(KIND_LABELS).size).toBe(5);
  });

  it("orders board groups as attention, moving and preparing", () => {
    expect([...JOB_BOARD_GROUP_ORDER]).toEqual(["attention", "moving", "preparing"]);
    expect(new Set(GROUP_LABELS).size).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Prevent label literals in implementation sources. Scan only quoted literals
// and JSX text nodes. Tests may legitimately assert short labels such as
// approval or evaluation, so they are outside this guard.
// ---------------------------------------------------------------------------

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function implementationFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      // Catalog files are canonical and stay outside this scan.
      if (entry === "locales" || entry === "node_modules") continue;
      files.push(...implementationFiles(path));
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.test\./.test(entry)) continue;
    files.push(path);
  }
  return files;
}

describe("preventing hardcoded kind and group labels", () => {
  // Read during collection so filesystem latency stays outside each test's timeout.
  const files = implementationFiles(appDir);
  const sources = files.map((file) => ({ file, source: readFileSync(file, "utf8") }));

  it("scans a nonempty set of files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  for (const [index, label] of [...KIND_LABELS, ...GROUP_LABELS].entries()) {
    it(`label ${index + 1} does not appear literally in implementation files outside locales/ and the label module`, () => {
      const literalPattern = new RegExp(`["'\`>]${label}["'\`<]`);
      for (const { file, source } of sources) {
        expect(literalPattern.test(source), `${relative(appDir, file)} hardcodes “${label}”`).toBe(
          false,
        );
      }
    });
  }

  it("avoids hardcoded amber tokens in employer decision modules", () => {
    const targets = [
      join(appDir, "components", "employer-journey-labels.ts"),
      join(appDir, "components", "employer-decision-card.tsx"),
      join(appDir, "employer-decisions.server.ts"),
      join(appDir, "job-board.server.ts"),
      // Candidate journey tests already cover the shared decision routes.
    ];
    for (const file of targets) {
      expect(/amber/i.test(readFileSync(file, "utf8")), file).toBe(false);
    }
  });
});
