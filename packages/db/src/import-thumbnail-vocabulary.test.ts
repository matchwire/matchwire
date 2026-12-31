import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { importSourceThumbnailStatusSchema } from "@matchwire/schema";
import { describe, expect, it } from "vitest";

/**
 * DB-free agreement gate for the thumbnail-lane vocabulary:
 * the Zod contract and the live `schema.ts` CHECK must carry the same closed
 * value list — columns are the lock, Zod is the gate, and neither may drift
 * from the other.
 */

const here = dirname(fileURLToPath(import.meta.url));

const CHECK_PATTERN = /profile_import_sources_thumbnail_status_check[\s\S]{0,200}?IN \(([^)]+)\)/;

function checkValues(source: string): string[] {
  const match = CHECK_PATTERN.exec(source);
  if (match?.[1] === undefined) throw new Error("thumbnail_status CHECK not found");
  return [...match[1].matchAll(/'([^']+)'/g)].map((value) => value[1] ?? "");
}

describe("thumbnail-status vocabulary agreement", () => {
  it("schema.ts CHECK mirrors importSourceThumbnailStatusSchema exactly", () => {
    const source = readFileSync(join(here, "schema.ts"), "utf8");
    expect(checkValues(source)).toEqual([...importSourceThumbnailStatusSchema.options]);
  });
});
