import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Structural guard for the one candidate-profile read: the raw whole-document
 * read must not re-enter a tool module. The seam is the person's own read and
 * refuses every credential that is not a candidate's, so a tool that reached
 * the raw read directly would skip that refusal and could serve the document
 * to a face that is not the person. The `pools.server` source-guard pattern: the
 * module's own source is read at test time and the banned identifier asserted
 * absent.
 */
describe("tool modules read a candidate profile only through the seam", () => {
  // Every source module in the package but the seam itself, walked rather
  // than listed: a tool reaches the raw read through a helper as easily as
  // directly, and a new module joins the guard without an edit here.
  const toolModules = readdirSync(new URL(".", import.meta.url))
    .filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "profile-read.ts",
    )
    .map((name) => `./${name}`);

  it("walks the modules the profile tools live in", () => {
    for (const module of ["./profile-tools.ts", "./conditions-tools.ts", "./tools.ts"]) {
      expect(toolModules).toContain(module);
    }
  });

  it("no module but the seam calls the raw profile read", () => {
    for (const module of toolModules) {
      const source = readFileSync(new URL(module, import.meta.url), "utf8");
      // The word boundary is what spares the legitimate longer names — in
      // these modules that is `getCandidateProfileTool` (tools.ts re-exports
      // it) and the seam call `readCandidateProfileForCredential`, whose own
      // spelling never contains the banned name.
      expect(source, module).not.toMatch(/\bgetCandidateProfile\b/);
    }
  });

  it("the seam holds the one raw call, behind the candidate-realm check", () => {
    const seam = readFileSync(new URL("./profile-read.ts", import.meta.url), "utf8");
    expect(seam).toMatch(/\bgetCandidateProfile\b/);
    expect(seam).toMatch(/realm !== "candidate"/);
  });
});
