import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!GENERATED.directories.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (
      entry.isFile() &&
      !GENERATED.files.has(entry.name) &&
      /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name)
    ) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

function sources(): { path: string; content: string }[] {
  const found: { path: string; content: string }[] = [];
  for (const layer of ["apps", "packages"]) {
    for (const entry of readdirSync(join(repoRoot, layer), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const dir of ["app", "src"]) {
        let files: string[];
        try {
          files = walk(join(repoRoot, layer, entry.name, dir));
        } catch {
          continue; // the layout dir does not exist for this workspace
        }
        for (const file of files) {
          found.push({
            path: relative(repoRoot, file).split(sep).join("/"),
            content: readFileSync(file, "utf8"),
          });
        }
      }
    }
  }
  return found;
}

const naming = (all: { path: string; content: string }[], token: string): string[] =>
  all
    .filter((file) => file.content.includes(token))
    .map((file) => file.path)
    .sort();

describe("only an explicit candidate action drafts a note for a self-discovered job", () => {
  const all = sources();

  it("the walk reads the tree (a sweep over nothing proves nothing)", () => {
    expect(all.length).toBeGreaterThan(500);
    expect(all.map((file) => file.path)).toContain("apps/web/app/decisions.server.ts");
    expect(all.map((file) => file.path)).toContain("packages/db/src/interest-note-drafts.ts");
  });

  it("setInterestNoteDraft is named only by its seam, the barrel, two registries' prose and the press handler", () => {
    // The BARE name, so an aliased import (`{ setInterestNoteDraft as keep }`)
    // or a property read (`mw.setInterestNoteDraft`) cannot slip a new trigger
    // past the scan: every file that can reach the writer has to spell it.
    expect(naming(all, "setInterestNoteDraft")).toEqual([
      "apps/web/app/decisions.server.ts",
      "packages/db/src/choke-write-coverage.ts",
      "packages/db/src/index.ts",
      "packages/db/src/interest-note-drafts.ts",
      "packages/db/src/schema.ts",
    ]);
    // Of those, only the seam (the definition) and the press handler (the
    // call) spell a call; the barrel re-exports and the other two are prose.
    expect(naming(all, "setInterestNoteDraft(")).toEqual([
      "apps/web/app/decisions.server.ts",
      "packages/db/src/interest-note-drafts.ts",
    ]);
  });

  it("the table itself is named only by the schema and its seam", () => {
    expect(naming(all, "interestNoteDrafts")).toEqual([
      "packages/db/src/interest-note-drafts.ts",
      "packages/db/src/schema.ts",
    ]);
  });

  it("the press handler is called only by the two routes that hold the note box", () => {
    expect(naming(all, "redraftMatchNote")).toEqual([
      "apps/web/app/decisions.server.ts",
      "apps/web/app/routes/decisions.tsx",
      "apps/web/app/routes/search-job.tsx",
    ]);
  });

  it("the page's read composes no generator", () => {
    const read = all.find((file) => file.path === "apps/web/app/search.server.ts");
    expect(read?.content).toContain("getInterestNoteDraft");
    for (const generator of ["draftMatchNoteText", "draftInterestNote", "rewrite.server"]) {
      expect(read?.content, generator).not.toContain(generator);
    }
  });
});
