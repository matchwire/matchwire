import { readFileSync } from "node:fs";
import { parse } from "jsonc-parser";

/**
 * The names a walk over the repository's source leaves alone: the ones this
 * package's `turbo.json` takes out of the `test` task's inputs. A walker that
 * prunes by these reads what the task hashes, and a name added to the
 * negations reaches it without an edit (docs/decisions/0062). The same module
 * sits in each package whose `test` globs the repository;
 * `scripts/turbo-root-inputs.test.mjs` holds the copies to one text.
 */
export interface GeneratedNames {
  /** A directory of one of these names is not descended into, at any depth. */
  readonly directories: ReadonlySet<string>;
  /** A file of one of these names is not read, wherever it sits. */
  readonly files: ReadonlySet<string>;
}

/** A negation written from the repository's root, in either spelling turbo takes. */
const ROOT_NEGATION = /^!(?:\$TURBO_ROOT\$\/|(?:\.\.\/)+)/;
const DIRECTORY_SHAPE = /^\*\*\/([^/*?{[]+)\/\*\*$/;
const FILE_SHAPE = /^\*\*\/([^/*?{[]+)$/;

/** The names the `test` task of this `turbo.json` text negates from the root. */
export function generatedNamesOf(turboJson: string): GeneratedNames {
  const config: { tasks?: { test?: { inputs?: string[] } } } = parse(turboJson);
  const directories = new Set<string>();
  const files = new Set<string>();
  for (const input of config.tasks?.test?.inputs ?? []) {
    if (!ROOT_NEGATION.test(input)) continue;
    const glob = input.replace(ROOT_NEGATION, "");
    const directory = DIRECTORY_SHAPE.exec(glob)?.[1];
    const file = FILE_SHAPE.exec(glob)?.[1];
    if (directory !== undefined) directories.add(directory);
    else if (file !== undefined) files.add(file);
    // A negation of any other shape drops files no walker could drop by name.
    else throw new Error(`${input} negates neither a directory name nor a file name`);
  }
  return { directories, files };
}

/** Read when called, never on import: `turbo.json` exists in a checkout, not beside a built package. */
export function generatedNames(): GeneratedNames {
  return generatedNamesOf(readFileSync(new URL("../../turbo.json", import.meta.url), "utf8"));
}
