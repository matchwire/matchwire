import { describe, expect, it } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";
import { countUuidInputFields, uuidInputPlan } from "./uuid-input";

/**
 * The wrapper lower-cases the uuid fields its reading of a tool's input
 * contract finds (`uuid-input.ts`). The reading knows a closed set of
 * container types, so a uuid under a type it does not know would be handed to
 * the handler in the caller's spelling, silently. This walks every core tool
 * and holds the number the reading finds to an independent statement of the
 * same contract: the number of `format: "uuid"` in the JSON Schema Zod writes
 * for its input side. Numbers only — `uuid-input.ts` says what that leaves.
 */

/** How many times `format: "uuid"` appears in a JSON Schema document. */
function countUuidFormats(node: unknown): number {
  if (Array.isArray(node))
    return node.reduce<number>((sum, item) => sum + countUuidFormats(item), 0);
  if (typeof node !== "object" || node === null) return 0;
  const own = (node as { format?: unknown }).format === "uuid" ? 1 : 0;
  return Object.values(node).reduce<number>((sum, child) => sum + countUuidFormats(child), own);
}

describe("the reading of uuid input fields", () => {
  it("finds as many uuid fields as each core tool's listed input schema states", () => {
    const found: Record<string, number> = {};
    const stated: Record<string, number> = {};
    for (const tool of productTools) {
      found[tool.name] = countUuidInputFields(uuidInputPlan(tool.inputSchema));
      stated[tool.name] = countUuidFormats(
        z.toJSONSchema(z.object(tool.inputSchema), { io: "input", unrepresentable: "any" }),
      );
    }
    expect(found).toEqual(stated);
    // A walk that stated nothing would agree with a reading that found nothing.
    expect(Object.values(stated).some((count) => count > 0)).toBe(true);
  });
});
