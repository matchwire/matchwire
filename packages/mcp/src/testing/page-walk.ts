import { expect } from "vitest";
import { toolErrorEnvelopeOf } from "../tool-error";

/**
 * Shared page-walk assertions for tool-level integration tests: given a way
 * to call one list tool, verify the cursor contract — page 1 → page 2
 * via `nextCursor` with disjointness, order continuity against the full
 * sequence, and the limit cap — plus the invalid-cursor refusal envelope.
 * Each tool's test supplies its own seeds and call closure; the protocol
 * assertions live here once.
 */

/** The subset of an MCP callTool result the walk needs. */
interface PageWalkResult {
  isError?: boolean | undefined;
  structuredContent?: unknown;
}

export interface PageWalkOptions {
  /** Call the tool with pagination args merged over the tool's own base args. */
  call: (args: { limit?: number; cursor?: string }) => Promise<PageWalkResult>;
  /** The output field carrying the page items (e.g. `"postings"`). */
  itemsField: string;
  /** Unique key of one item — the same identity the tool's cursorKey uses. */
  keyOf: (item: unknown) => string;
  /** Expected total item count across the whole walk (the seeded size). */
  expectTotal: number;
}

function pageOf(
  result: PageWalkResult,
  itemsField: string,
): { items: unknown[]; nextCursor: string | null } {
  expect(result.isError).toBeFalsy();
  const structured = result.structuredContent as Record<string, unknown>;
  const items = structured[itemsField];
  expect(Array.isArray(items)).toBe(true);
  expect(structured).toHaveProperty("nextCursor");
  return { items: items as unknown[], nextCursor: structured.nextCursor as string | null };
}

/**
 * Walk the tool page by page with `limit: 1` and assert: every page is
 * capped, consecutive pages are disjoint, the concatenation equals the
 * single full read (order continuity + joint exhaustiveness), and the final
 * page carries `nextCursor: null`.
 */
export async function expectPagedWalk(options: PageWalkOptions): Promise<void> {
  const { call, itemsField, keyOf, expectTotal } = options;
  expect(expectTotal).toBeGreaterThanOrEqual(2); // a 1-item walk proves nothing

  // The full sequence in one page — the order oracle for the walk.
  const full = pageOf(await call({ limit: 50 }), itemsField);
  expect(full.items).toHaveLength(expectTotal);
  expect(full.nextCursor).toBeNull();
  const fullKeys = full.items.map(keyOf);
  expect(new Set(fullKeys).size).toBe(expectTotal); // keys are actually unique

  const collected: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < expectTotal; i++) {
    const page = pageOf(
      await call({ limit: 1, ...(cursor !== undefined && { cursor }) }),
      itemsField,
    );
    expect(page.items).toHaveLength(1); // the cap; short only on the final page
    collected.push(...page.items.map(keyOf));
    if (i < expectTotal - 1) {
      expect(page.nextCursor).not.toBeNull();
      cursor = page.nextCursor ?? undefined;
    } else {
      expect(page.nextCursor).toBeNull();
    }
  }
  // Disjoint, in order, jointly exhaustive — byte-equal to the full read.
  expect(collected).toEqual(fullKeys);
}

/**
 * A garbage cursor refuses with the central envelope
 * (`refused`/`invalid_cursor`) and the standard tool-named message.
 */
export async function expectInvalidCursorRefusal(
  call: PageWalkOptions["call"],
  toolName: string,
): Promise<void> {
  const result = await call({ cursor: "definitely-not-a-cursor" });
  expect(result.isError).toBe(true);
  expect(toolErrorEnvelopeOf(result)?.error).toEqual({ code: "refused", reason: "invalid_cursor" });
  const { content } = result as { content?: Array<{ type: string; text: string }> };
  expect(content?.[0]?.text).toBe(
    `invalid cursor: pass a nextCursor returned by a previous ${toolName} call ` +
      "with the same other arguments, or omit it to start from the first page",
  );
}
