import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NON_DB_PII_STORE_CLASSIFICATION, linkOrTextMaterialSpec } from "@matchwire/db";
import {
  hasStoredImportOriginal,
  IMPORT_PASTE_MAX_CHARS,
  IMPORT_STORED_OBJECT_KEY_PREFIX,
  MATERIAL_DISCLOSURE_SOURCE_KINDS,
} from "@matchwire/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { registerMaterialTool } from "./material-shelf-tools";

/**
 * File registration is human-UI-only; the URL and paste arms are not a
 * substitute for it. `binary-absence.test.ts` is the sibling that watches the
 * BYTES; this file watches the substitution.
 *
 * Anchored where an adversary cannot rename: kind literals are held by the
 * `profile_import_sources_kind_check` CHECK constraint (text + CHECK, not a PG
 * enum), so renaming one needs a migration; the erasure ledger's writer array
 * is already watched from the other side by the repo-scan gate in
 * `non-db-erasure-coverage.ts`, which fails an UNREGISTERED writer — this file
 * fails a REGISTERED one that sits under `packages/mcp/`. A guard keyed on a
 * body FIELD name would anchor on what the caller chooses instead.
 *
 * G1 samples an input CLASS, so on its own it says nothing about a smuggle
 * conditioned on an input it never draws (a `.pdf` suffix, one host). G4 is
 * what closes that, and it closes the hand-built literal with it: G3 fails
 * only a writer REGISTERED in the ledger, and a hand-built row writes no
 * object at all, so it would reach neither the ledger nor the repo scan.
 *
 * Declared reach — G4 matches SOURCE TEXT, so a stored-object ref assembled
 * from fragments (`"impo" + "rts/"`), read from a constant in another module,
 * or built from a variable escapes it. That residue is named, not closed. A
 * NEW material tool is out of reach here too and is caught by
 * `tool-scope.test.ts`'s scope census (verified: it fails on an added tool).
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Public https hosts the SSRF guard accepts: RFC 2606 names are deliberately not private-use. */
const PUBLIC_HOSTS = ["example.com", "example.org", "portfolio.example", "cv.example.net"];
const ALPHANUM = "abcdefghijklmnopqrstuvwxyz0123456789".split("");
const word = (max: number) =>
  fc.array(fc.constantFrom(...ALPHANUM), { minLength: 1, maxLength: max }).map((cs) => cs.join(""));

/** The suffix is drawn too: a smuggle keyed on ".pdf" must not sit outside the sampled class. */
const publicHttpsUrl = fc
  .tuple(
    word(12),
    fc.constantFrom(...PUBLIC_HOSTS),
    fc.array(word(8), { maxLength: 3 }),
    fc.constantFrom("", ".pdf", ".docx", ".json"),
  )
  .map(([sub, host, segments, suffix]) => `https://${sub}.${host}/${segments.join("/")}${suffix}`);

/** Always survives the trim, so the arm's positive path is actually exercised. */
const nonBlankPaste = fc
  .tuple(
    fc.constantFrom("Work history", "Résumé", "Resume\n2020", "x"),
    fc.string({ maxLength: 120 }),
  )
  .map(([head, tail]) => `${head}${tail}`);

/**
 * The two arms, tied to the tool's OWN declared inputs below rather than typed
 * out — a third arm added to the tool makes this probe set incomplete and the
 * binding assertion red, instead of silently going unprobed.
 */
const ARM_PROBES = [
  { field: "url", arbitrary: publicHttpsUrl, build: (v: string) => ({ kind: "url", url: v }) },
  {
    field: "pastedText",
    arbitrary: nonBlankPaste,
    build: (v: string) => ({ kind: "pasted_text", content: v }),
  },
] as const;

function expectSchemaKindConstraint() {
  const schemaSource = readFileSync(join(repoRoot, "packages/db/src/schema.ts"), "utf8");
  const constraint = schemaSource.match(
    /"profile_import_sources_kind_check",\s*sql`\$\{table\.kind\} IN \(([^)]+)\)`/,
  );
  expect(constraint).not.toBeNull();
  const constrained = [...(constraint?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map(
    (match) => match[1],
  );
  expect(constrained).toEqual([
    "file_json_resume",
    "file_document",
    "url",
    "lapras",
    "pasted_text",
  ]);
}

describe("material file registration has no agent arm", () => {
  it("G1: neither arm's generator can produce a stored original", () => {
    const declaredArms = Object.keys(registerMaterialTool.inputSchema)
      .filter((key) => key !== "personId")
      .sort();
    expect(declaredArms).toEqual(["pastedText", "url"]);
    expect(ARM_PROBES.map((probe) => probe.field).sort()).toEqual(declaredArms);

    const observedKinds = new Set<string>();
    const observedKeys = new Map<string, string>();
    for (const probe of ARM_PROBES) {
      fc.assert(
        fc.property(probe.arbitrary, (value) => {
          const built = linkOrTextMaterialSpec(
            probe.build(value) as Parameters<typeof linkOrTextMaterialSpec>[0],
          );
          if (!built.ok) return;
          observedKinds.add(built.spec.kind);
          observedKeys.set(built.spec.kind, Object.keys(built.spec).sort().join(","));
          expect(hasStoredImportOriginal(built.spec.ref)).toBe(false);
        }),
      );
    }

    // Without these two, a generator that refused EVERY input would pass the
    // property above vacuously — nothing else here counts what got through.
    expect([...observedKinds].sort()).toEqual(["pasted_text", "url"]);
    expect(Object.fromEntries(observedKeys)).toEqual({
      pasted_text: "content,kind,label,ref",
      url: "kind,label,ref",
    });
  });

  it("G1: the refusals stay the three the arms declare", () => {
    expect(linkOrTextMaterialSpec({ kind: "url", url: "http://portfolio.example/works" })).toEqual({
      ok: false,
      reason: "invalid_url",
    });
    expect(linkOrTextMaterialSpec({ kind: "pasted_text", content: " \r\n  " })).toEqual({
      ok: false,
      reason: "blank_paste",
    });
    expect(
      linkOrTextMaterialSpec({
        kind: "pasted_text",
        content: "a".repeat(IMPORT_PASTE_MAX_CHARS + 1),
      }),
    ).toEqual({ ok: false, reason: "paste_too_long" });
  });

  it("G2: the kinds an agent can reach and the kinds disclosure can open barely overlap", () => {
    const reachable = ARM_PROBES.map((probe) => {
      const built = linkOrTextMaterialSpec(
        probe.build(
          probe.field === "url" ? "https://cv.example.net/a" : "Work history",
        ) as Parameters<typeof linkOrTextMaterialSpec>[0],
      );
      if (!built.ok) throw new Error(`probe ${probe.field} refused: ${built.reason}`);
      return built.spec.kind;
    }).sort();

    expect(MATERIAL_DISCLOSURE_SOURCE_KINDS).toEqual([
      "file_json_resume",
      "file_document",
      "pasted_text",
    ]);
    expect(reachable).toEqual(["pasted_text", "url"]);
    expect(
      MATERIAL_DISCLOSURE_SOURCE_KINDS.filter((kind) => !reachable.includes(kind)).sort(),
    ).toEqual(["file_document", "file_json_resume"]);
    // The intersection is one kind: a paste, whose body reaches the employer
    // without a stored file.
    expect(MATERIAL_DISCLOSURE_SOURCE_KINDS.filter((kind) => reachable.includes(kind))).toEqual([
      "pasted_text",
    ]);

    // The anchor itself, read rather than assumed: a rename needs a migration.
    expectSchemaKindConstraint();
  });

  it("G4: no module on the agent's registration path names a stored original", () => {
    const mcpSrc = join(repoRoot, "packages/mcp/src");
    const generator = join(repoRoot, "packages/db/src/profile-import-sources.ts");
    const shelfTools = join(mcpSrc, "material-shelf-tools.ts");
    const self = fileURLToPath(import.meta.url);
    const swept = readdirSync(mcpSrc, { recursive: true, encoding: "utf8" })
      .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"))
      .map((entry) => join(mcpSrc, entry))
      .filter((path) => path !== self)
      .concat(generator);

    // Identity, not a cardinality floor: a walk that silently lost a root
    // still clears any count this file could plausibly assert.
    expect(swept).toContain(shelfTools);
    expect(swept).toContain(generator);

    const sources = new Map(swept.map((path) => [path, readFileSync(path, "utf8")] as const));
    // Proof the walk read the real carriers rather than empty files.
    expect(sources.get(shelfTools)).toContain("register_material");
    expect(sources.get(generator)).toContain("linkOrTextMaterialSpec");

    const banned = [IMPORT_STORED_OBJECT_KEY_PREFIX, "file_document", "file_json_resume"];
    const hits = (source: string) => banned.filter((token) => source.includes(token));
    // Positive control: the predicate can see a planted row, so an empty
    // offender list below means absence rather than a broken matcher.
    expect(hits('{ kind: "file_document", ref: "imports/x/y.pdf" }')).toEqual([
      "imports/",
      "file_document",
    ]);

    const offenders = [...sources]
      .map(([path, source]) => [path.slice(repoRoot.length + 1), hits(source)] as const)
      .filter(([, tokens]) => tokens.length > 0);
    expect(offenders).toEqual([]);
  });

  it("G3: no writer of the import object store lives under packages/mcp", () => {
    // Pinned before the lookup: a renamed ledger key would make `writers`
    // undefined and every filter below trivially empty.
    expect(Object.keys(NON_DB_PII_STORE_CLASSIFICATION)).toContain("s3_import_objects");
    const entry = NON_DB_PII_STORE_CLASSIFICATION.s3_import_objects;
    // Empty rather than optional-chained to nothing: a missing entry has to
    // fail the non-empty check below, not slip through as a satisfied filter.
    const writers = entry === undefined ? [] : [...entry.writers];
    expect(writers.length).toBeGreaterThan(0);
    expect(writers.filter((writer) => writer.startsWith("packages/mcp/"))).toEqual([]);
  });
});
