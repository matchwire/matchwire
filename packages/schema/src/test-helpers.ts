/**
 * Shared vitest helpers (not part of the published contract surface — nothing
 * here is exported from `index.ts`). Living outside `*.test.ts` keeps
 * importing them from re-registering another file's tests.
 */

/** Structural walk: every object schema in the tree, at any depth. */
export function collectObjectDefs(
  schema: unknown,
  seen = new Set<unknown>(),
): Array<Record<string, unknown>> {
  if (schema === null || typeof schema !== "object" || seen.has(schema)) return [];
  seen.add(schema);
  const def = (schema as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
  if (!def) return [];
  const found: Array<Record<string, unknown>> = [];
  if (def.type === "object") {
    found.push(def);
    for (const child of Object.values(def.shape as Record<string, unknown>)) {
      found.push(...collectObjectDefs(child, seen));
    }
  }
  for (const key of ["innerType", "element", "in", "out"]) {
    if (def[key]) found.push(...collectObjectDefs(def[key], seen));
  }
  for (const option of (def.options as unknown[] | undefined) ?? []) {
    found.push(...collectObjectDefs(option, seen));
  }
  return found;
}

/** The catchall type of an object def — `"never"` means strict. */
export const catchallType = (def: Record<string, unknown>) =>
  (def.catchall as { _zod?: { def?: { type?: string } } } | undefined)?._zod?.def?.type;

function isUrlSlot(leaf: string | undefined) {
  return leaf === "url" || leaf === "uri" || leaf === "sameAs";
}

/**
 * A schema-valid string of exactly `length` characters for the field named by
 * the path's last string segment: URL-shaped for url slots, address-shaped
 * for email slots, digits for phone slots, plain filler otherwise — so a
 * length-limit test never
 * trips the field's format validation instead.
 */
export function boundaryStringOfLength(
  path: ReadonlyArray<string | number>,
  length: number,
): string {
  const leaf = [...path].reverse().find((segment) => typeof segment === "string");
  if (isUrlSlot(leaf)) {
    return `https://example.com/${"a".repeat(length - "https://example.com/".length)}`;
  }
  if (leaf === "email") {
    return `${"a".repeat(length - "@example.com".length)}@example.com`;
  }
  // Phone slots admit only the customary character class — digits pass.
  if (leaf === "phone") return "1".repeat(length);
  return "a".repeat(length);
}

/**
 * Deep-clone `document` and replace the string at a string-limit rule's path
 * pattern with `value`. Each `"*"` resolves to the first array index under
 * which the remaining pattern reaches an existing string — so in an array
 * whose first entry omits an optional field, it picks the first entry that
 * carries the field. Throws when the fixture does not cover the path:
 * the limit tables and the complete fixtures must not drift apart.
 */
export function withBoundaryStringAt<T>(
  document: T,
  pattern: ReadonlyArray<string>,
  value: string,
): { document: T; path: Array<string | number> } {
  const clone = structuredClone(document);
  const path = resolvePattern(clone, pattern);
  if (path === undefined) {
    throw new Error(`fixture covers no string at pattern ${pattern.join(".")}`);
  }
  let node: unknown = clone;
  for (const segment of path.slice(0, -1)) {
    node = (node as Record<string | number, unknown>)[segment];
  }
  const leaf = path[path.length - 1];
  if (leaf === undefined) throw new Error("empty string-limit pattern");
  (node as Record<string | number, unknown>)[leaf] = value;
  return { document: clone, path };
}

function resolvePattern(
  value: unknown,
  pattern: ReadonlyArray<string>,
): Array<string | number> | undefined {
  if (pattern.length === 0) {
    return typeof value === "string" ? [] : undefined;
  }
  const [head, ...rest] = pattern;
  if (head === undefined) return undefined;
  if (head === "*") {
    if (!Array.isArray(value)) return undefined;
    for (let index = 0; index < value.length; index++) {
      const resolved = resolvePattern(value[index], rest);
      if (resolved !== undefined) return [index, ...resolved];
    }
    return undefined;
  }
  const isNonRecordValue = typeof value !== "object" || value === null || Array.isArray(value);
  if (isNonRecordValue) return undefined;
  const resolved = resolvePattern((value as Record<string, unknown>)[head], rest);
  return resolved === undefined ? undefined : [head, ...resolved];
}
