import type { ExtensionBundleSlot, ExtensionSlot } from "./slots";
import { type Edition, type EditionState, editionState } from "./state";

/**
 * Registration capability handed to the EE module's
 * `register(registry, host)` — the only write path into the extension state.
 * The core itself never registers: core defaults live at the consumption site
 * as the "no extension" branch.
 */
export interface EditionRegistry {
  /** Register the implementation for a slot. Exactly one per slot per process. */
  register<T>(slot: ExtensionSlot<T>, implementation: T): void;
}

/** Loader-internal: build the write handle over the shared state. */
export function createRegistryHandle(state: EditionState): EditionRegistry {
  return {
    register(slot, implementation) {
      if (state.extensions.has(slot.key)) {
        throw new Error(
          `Extension slot "${slot.id}" is already registered — a slot takes exactly one ` +
            "implementation per process. A double registration usually means two EE modules " +
            "were loaded or loader idempotency was bypassed. See docs/decisions/0037.",
        );
      }
      state.extensions.set(slot.key, implementation);
    },
  };
}

function requireLoadedState(): EditionState & { edition: Edition } {
  const state = editionState();
  if (state.edition === undefined) {
    throw new Error(
      state.loadPromise === undefined
        ? "Edition state has not been initialized — call loadEdition() once during server " +
            "boot (apps/web via app/edition.server.ts; apps/backend server AND worker via " +
            "src/edition-boot.ts; stdio MCP in startStdio) before reading the edition " +
            "or extensions. There is no silent community fallback. See docs/decisions/0037."
        : "loadEdition() was called but has not completed — either the load is still in " +
            "flight (await it before reading), or it failed and a failed load of a " +
            "configured EE module aborts the boot. See docs/decisions/0037.",
    );
  }
  return state as EditionState & { edition: Edition };
}

/** Which edition this process runs. Hard-errors until the boot loader completed. */
export function getEdition(): Edition {
  return requireLoadedState().edition;
}

/** Whether an implementation is registered for the slot. Hard-errors before load. */
export function hasExtension<T>(slot: ExtensionSlot<T>): boolean {
  return requireLoadedState().extensions.has(slot.key);
}

/**
 * The registered implementation for the slot. Hard-errors before load and on an
 * unregistered slot — consumption sites guard with {@link hasExtension} and take
 * the core-default branch when it returns false.
 */
export function getExtension<T>(slot: ExtensionSlot<T>): T {
  const state = requireLoadedState();
  if (!state.extensions.has(slot.key)) {
    throw new Error(
      `No implementation registered for extension slot "${slot.id}" — guard the read with ` +
        "hasExtension() (core-default branch), or have the EE module's register(registry, host) " +
        "provide it.",
    );
  }
  return state.extensions.get(slot.key) as T;
}

/** What every unregistered bundle slot reads as: nothing was contributed. */
const EMPTY_BUNDLE: readonly never[] = Object.freeze([]);

/**
 * The bundle registered for the slot, or the empty bundle when the slot is
 * unregistered — a composition point reads this and adds whatever it finds, so
 * community carries no branch and adds nothing. Hard-errors before load like
 * every other read. A registered bundle is returned as the very array the EE
 * module registered (never copied, never frozen), so duplicate module copies
 * read one reference. The registry stays ignorant of kinds: the only shape it
 * checks is "an array", and it checks it here, at the read — each kind
 * validates its own items where it composes them.
 */
export function getExtensionBundle<T>(slot: ExtensionBundleSlot<T>): readonly T[] {
  const state = requireLoadedState();
  if (!state.extensions.has(slot.key)) return EMPTY_BUNDLE;
  const registered = state.extensions.get(slot.key);
  if (!Array.isArray(registered)) {
    throw new Error(
      `Extension slot "${slot.id}" is read as a bundle but the registered value is not an ` +
        "array — a bundle slot takes one readonly array, registered once inside the EE " +
        "module's register(registry, host).",
    );
  }
  return registered as readonly T[];
}
