/**
 * Where what a loaded module adds beside a core vocabulary is kept: plain
 * data on `globalThis`, under a `Symbol.for` key of the vocabulary's own. A
 * process can evaluate this package more than once (a server bundle that
 * inlines workspace packages next to the copy in node_modules), and every
 * copy has to read the same additions; a module-scope variable would give
 * each copy its own.
 *
 * The additions are put once, at boot, and are fixed from the first read on.
 * Whatever embeds the composed vocabulary resolves it once and keeps what it
 * resolved, so an addition arriving after a read would be accepted in one
 * place and refused in another. Putting different additions after a read is
 * therefore an error, never a silent change. What is kept is a frozen copy,
 * so nothing holding a reference can change it either.
 *
 * This file holds the cell and nothing about what an addition means; each
 * vocabulary names its key, its frozen copy and its error beside its own
 * checks.
 */

interface AdditionCell<Addition> {
  additions: readonly Addition[];
  read: boolean;
}

/** One vocabulary's additions in this process. */
export interface AdditionStore<Addition> {
  /** The additions, and from this call on they are fixed. */
  read(): readonly Addition[];
  /** Whether anything has read the additions in this process yet. */
  wasRead(): boolean;
  /**
   * Put the additions. Before the first read they replace what was there;
   * after it, the same additions again change nothing and different ones
   * throw. "The same" is the same JSON text, so the caller hands entries whose
   * fields are in one fixed order.
   */
  put(additions: readonly Addition[]): void;
}

/**
 * The store under `key`. `frozenCopy` returns one addition copied and frozen
 * at every level; `fixedAfterRead` is what the error says when different
 * additions arrive after a read.
 */
export function additionStore<Addition>(
  key: symbol,
  frozenCopy: (addition: Addition) => Addition,
  fixedAfterRead: string,
): AdditionStore<Addition> {
  type CellGlobal = { [key: symbol]: AdditionCell<Addition> | undefined };
  const cell = (): AdditionCell<Addition> => {
    const globals = globalThis as CellGlobal;
    const existing = globals[key];
    if (existing !== undefined) return existing;
    const created: AdditionCell<Addition> = { additions: [], read: false };
    globals[key] = created;
    return created;
  };
  return {
    read() {
      const current = cell();
      current.read = true;
      return current.additions;
    },
    wasRead() {
      return cell().read;
    },
    put(additions) {
      const current = cell();
      if (!current.read) {
        current.additions = Object.freeze(additions.map(frozenCopy));
        return;
      }
      if (JSON.stringify(current.additions) === JSON.stringify(additions)) return;
      throw new Error(fixedAfterRead);
    },
  };
}
