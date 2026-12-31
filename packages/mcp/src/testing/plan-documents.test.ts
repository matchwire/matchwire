import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { planningDocuments } from "./plan-documents";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

// The vocabulary sweeps forbid words in these files. A sweep that read nothing
// would pass, so this pins what they read.
it("reads the README and the template of prd/ and specs/, and nothing else", () => {
  expect(planningDocuments(repoRoot).map((path) => relative(repoRoot, path))).toEqual([
    "prd/README.md",
    "prd/_template.md",
    "specs/README.md",
    "specs/_template.md",
  ]);
});
