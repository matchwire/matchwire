import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appRoot = dirname(fileURLToPath(import.meta.url));
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself — and so a verbatim
// replace-all over a retired key cannot rewrite the ban into vacuity.
const RETIRED_TOKENS = ["desiredSalary" + "Min", "desiredSalary" + "Max"] as const;

// The walk's one scoping list: every text format the app directory carries.
const SCANNED_EXTENSIONS = [".ts", ".tsx", ".json", ".mjs", ".css"] as const;

function scannedFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...scannedFiles(full));
    } else if (entry.isFile() && SCANNED_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      files.push(full);
    }
  }
  return files;
}

// Read during collection so filesystem latency stays outside each test's timeout.
const SCANNED_TEXT = new Map(
  scannedFiles(appRoot).map((file) => [file, readFileSync(file, "utf8")] as const),
);

const hasRetiredToken = (text: string): boolean =>
  RETIRED_TOKENS.some((token) => text.includes(token));

function expectWalkReadRealCorpus(files: string[], nonTrivialBytes: number) {
  const scanned = new Set(files.map((file) => relative(appRoot, file)));
  for (const carrier of [
    "candidate-facet-codec.ts",
    "candidates.server.ts",
    "components/job-posting-editor.tsx",
    "routes/candidates-count.tsx",
    "locales/ja/jobs.json",
  ]) {
    expect(scanned).toContain(carrier);
  }
  for (const ext of SCANNED_EXTENSIONS) {
    expect(
      files.some((file) => file.endsWith(ext)),
      `extension ${ext} contributed no files`,
    ).toBe(true);
  }
  expect(files.length).toBeGreaterThan(800);
  expect(nonTrivialBytes).toBeGreaterThan(1_000_000);
}

describe("retired salary scalar vocabulary in the web app", () => {
  it("no file under apps/web/app spells a retired salary scalar key", () => {
    const files = [...SCANNED_TEXT.keys()];
    const offenders: string[] = [];
    let nonTrivialBytes = 0;
    for (const [file, text] of SCANNED_TEXT) {
      if (file === guardFile) continue;
      nonTrivialBytes += text.length;
      if (hasRetiredToken(text)) offenders.push(relative(appRoot, file));
    }
    // Anti-vacuity: the walk read a real corpus, and it read exactly the
    // surface this retirement rewired — pinned by identity, so dropping a
    // subtree or an extension from the walk goes red instead of green.
    expectWalkReadRealCorpus(files, nonTrivialBytes);
    expect(offenders).toEqual([]);
  });

  it("the matcher fires on both retired spellings (planted hits)", () => {
    for (const token of RETIRED_TOKENS) {
      expect(hasRetiredToken(`params.set("${token}", value)`)).toBe(true);
    }
    // The successor vocabulary never trips the ban.
    expect(hasRetiredToken('params.append("desiredSalary", "JPY:1..2")')).toBe(false);
    expect(hasRetiredToken("desiredSalaries: [row]")).toBe(false);
  });
});
