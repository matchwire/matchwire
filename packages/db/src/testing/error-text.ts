import { inspect } from "node:util";

/**
 * The strings a thrown value can give a reader: its message and stack, each
 * own property (hidden and symbol-keyed ones too) followed through the
 * `cause` chain and any nested object, and for every object on the way what
 * `String()` and `toJSON()` make of it, bytes read back as UTF-8, and Node's
 * own rendering at full depth. A test that says "the token is not in the
 * error" asserts over all of them — a value kept on a property nobody prints
 * today is one `console.error(error)` away from a log. Out of its reach: a
 * value only the object's own code can read (a private field nothing above
 * gives out), and a value that is encoded or split.
 */
export function everyStringOf(thrown: unknown): string[] {
  const out: string[] = [inspect(thrown, { depth: null, showHidden: true, getters: true })];
  const seen = new Set<unknown>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (ArrayBuffer.isView(value)) {
      out.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8"));
      return;
    }
    if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
      out.push(Buffer.from(value).toString("utf8"));
      return;
    }
    out.push(String(value));
    const { toJSON } = value as { toJSON?: unknown };
    if (typeof toJSON === "function") walk(toJSON.call(value));
    if (value instanceof Map || value instanceof Set) {
      for (const entry of value) walk(entry);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "string") out.push(key);
      walk((value as Record<PropertyKey, unknown>)[key]);
    }
  };
  walk(thrown);
  return out;
}
