/**
 * The slot primitive — the core declares WHAT can be extended (slot ids and
 * their types are core assets); a loaded EE module supplies implementations
 * through `register(registry, host)`. Slot identity is the `Symbol.for` key,
 * never object identity: a separately bundled EE copy of this module derives
 * the same symbol, so its registrations meet the core's reads across duplicate
 * module instances (see ../state.ts).
 */

declare const extensionType: unique symbol;

/** Slot descriptor binding a stable id to its implementation type `T`. */
export interface ExtensionSlot<T> {
  /** Stable human-readable id; also the `Symbol.for` key suffix. */
  readonly id: string;
  /** Identity across module copies: `Symbol.for("matchwire.edition.slot:" + id)`. */
  readonly key: symbol;
  /** Phantom type carrier — never present at runtime. */
  readonly [extensionType]?: T;
}

/**
 * A slot whose value is a bundle: one readonly array of contributions of one
 * kind. The EE module registers the whole array ONCE inside
 * `register(registry, host)`; the registry keeps its
 * one-implementation-per-slot meaning, so a second array for the same slot is
 * the same hard error as any double registration. Composition points read it with `getExtensionBundle`,
 * where an unregistered slot is the empty bundle.
 */
export type ExtensionBundleSlot<T> = ExtensionSlot<readonly T[]>;

/**
 * Declare an extension slot. Deliberately not part of the package's public
 * API: slots are declared inside this package (one file per kind under this
 * directory) so "type = core asset, implementation = EE" stays structural
 * (docs/decisions/0037).
 */
export function declareExtensionSlot<T>(id: string): ExtensionSlot<T> {
  return { id, key: Symbol.for(`matchwire.edition.slot:${id}`) };
}

/** A module is built on its own, so its types are a promise: a reader checks the value itself. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
