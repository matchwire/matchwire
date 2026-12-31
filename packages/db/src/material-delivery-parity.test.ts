import {
  disclosedMaterialSchema,
  IMPORT_STORED_OBJECT_KEY_PREFIX,
  type ImportSourceKind,
  importSourceKindSchema,
  isMaterialDisclosureSourceKind,
  MATERIAL_DISCLOSURE_SOURCE_KINDS,
  type MaterialDisclosureSourceKind,
  materialDeliveryRoute,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { linkOrTextMaterialSpec } from "./profile-import-sources";

/**
 * The per-material disclosure VOCABULARY and the DELIVERY PATH are one set,
 * checked in both directions by running the real judgement over a
 * representative row of every kind — never by matching strings, so there is no
 * banned-token list here to audit for spelling.
 *
 * What this file does NOT assert, named rather than implied. It never asserts
 * that a WRITER puts keys under the shared prefix: the tray composes its key
 * from `IMPORT_STORED_OBJECT_KEY_PREFIX`, so that link is structural rather
 * than tested, while `export-archive.server.ts`, `delete-person.ts`, and the
 * nightly file removal in `packages/jobs` still spell the same prefix
 * independently and nothing pins their agreement — measured by moving the
 * constant and watching all three stay green. Nor
 * does it assert that any organization may read a given row — that is the
 * gate, a different choke, covered by the material-disclosure integration
 * lane. It says only: whatever the vocabulary admits, the delivery judgement
 * can route — and whatever the vocabulary refuses, it cannot.
 */

type DeliverableRow = { kind: ImportSourceKind; ref: string; content: string | null };

/** A paste row exactly as the shipped generator builds one — not a hand-written literal. */
function pasteRow(content: string): DeliverableRow {
  const built = linkOrTextMaterialSpec({ kind: "pasted_text", content });
  if (!built.ok) throw new Error(`the paste fixture must build a row: ${built.reason}`);
  return { kind: built.spec.kind, ref: built.spec.ref, content: built.spec.content ?? null };
}

/** A URL row from the same generator, so the refused arm is as real as the admitted one. */
function urlRow(url: string): DeliverableRow {
  const built = linkOrTextMaterialSpec({ kind: "url", url });
  if (!built.ok) throw new Error(`the url fixture must build a row: ${built.reason}`);
  return { kind: built.spec.kind, ref: built.spec.ref, content: built.spec.content ?? null };
}

/**
 * One representative row per kind. The two registries are keyed by the TYPES,
 * so a misspelt kind, a missing kind, and a kind that changes sides are all
 * compile errors rather than a case that silently stops being covered.
 */
const INSIDE: Record<MaterialDisclosureSourceKind, DeliverableRow> = {
  file_json_resume: {
    kind: "file_json_resume",
    ref: `${IMPORT_STORED_OBJECT_KEY_PREFIX}person/resume-1a2b.json`,
    content: null,
  },
  file_document: {
    kind: "file_document",
    ref: `${IMPORT_STORED_OBJECT_KEY_PREFIX}person/cv-3c4d.pdf`,
    content: null,
  },
  pasted_text: pasteRow("Resume\n2020-2026 Matchwire Ltd."),
};

const OUTSIDE: Record<Exclude<ImportSourceKind, MaterialDisclosureSourceKind>, DeliverableRow> = {
  url: urlRow("https://example.com/portfolio"),
  lapras: { kind: "lapras", ref: "lapras", content: null },
};

const outsideKinds = importSourceKindSchema.options.filter(
  (kind) => !isMaterialDisclosureSourceKind(kind),
);

describe("materialDeliveryRoute — vocabulary/delivery parity", () => {
  it("carries a representative row for exactly the vocabulary, no more and no less", () => {
    expect([...outsideKinds].sort()).toEqual(["lapras", "url"]);
  });

  it("gives every kind in the vocabulary a delivery route", () => {
    const observed = new Map<MaterialDisclosureSourceKind, string>();
    for (const kind of MATERIAL_DISCLOSURE_SOURCE_KINDS) {
      const route = materialDeliveryRoute(INSIDE[kind]);
      expect(route, `${kind} is disclosable but has no delivery route`).not.toBeNull();
      if (route !== null) observed.set(kind, route);
    }
    expect(observed.size).toBe(MATERIAL_DISCLOSURE_SOURCE_KINDS.length);
    expect([...new Set(observed.values())].sort()).toEqual(["inline_text", "stored_original"]);
    expect(observed.get("pasted_text")).toBe("inline_text");
  });

  it("gives no kind outside the vocabulary a delivery route", () => {
    expect(outsideKinds.length).toBeGreaterThan(0);
    for (const kind of outsideKinds) {
      expect(materialDeliveryRoute(OUTSIDE[kind]), `${kind} is not disclosable`).toBeNull();
    }
  });

  it("refuses a paste row with no body to serve", () => {
    expect(materialDeliveryRoute({ ...INSIDE.pasted_text, content: null })).toBeNull();
    // Zero bytes is not a delivery: serving it would still write a receipt.
    expect(materialDeliveryRoute({ ...INSIDE.pasted_text, content: "" })).toBeNull();
  });

  it("keeps the employer-facing material projection metadata-only", () => {
    expect(Object.keys(disclosedMaterialSchema.shape).sort()).toEqual([
      "createdAt",
      "id",
      "kind",
      "label",
    ]);
  });
});
