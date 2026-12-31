/**
 * Drop the object keys whose value is an empty string or undefined, at any
 * depth, before the server parse. An empty string in an array stays.
 */
export function prune<T>(value: T): T {
  if (Array.isArray(value)) return value.map(prune) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const pruned = prune(child);
      if (pruned === undefined || pruned === "") continue;
      out[key] = pruned;
    }
    return out as T;
  }
  return value;
}
