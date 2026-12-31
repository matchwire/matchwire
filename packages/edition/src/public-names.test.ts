import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import snapshot from "../public-names.json";

/**
 * The set of names each entry of this package publishes, pinned by identity
 * against `../public-names.json` — the hand-maintained snapshot a PR that adds
 * or removes a public name replaces in the same change (README, "Public
 * names"). One name fewer or one name more is red; the private EE module is
 * written against these names and its build is not visible from here.
 *
 * Two instruments. The barrel is READ with TypeScript's parser: each
 * `export { … } from` element and each top-level `export const|function|class|
 * interface|type|enum` declaration, split into values and types by the `type`
 * modifier (`verbatimModuleSyntax` makes a type-only name carry it). Then the
 * values are also RUN: `Object.keys(await import(entry))` has to agree.
 */

interface PublicNames {
  readonly values: readonly string[];
  readonly types: readonly string[];
}

const ENTRIES: Readonly<Record<string, string>> = {
  ".": "index.ts",
  "./testing": "testing.ts",
};

/** The same two entries, run: the module each one resolves to. */
const LOADERS: Readonly<Record<string, () => Promise<Record<string, unknown>>>> = {
  ".": () => import("./index"),
  "./testing": () => import("./testing"),
};

/** The names a barrel's text publishes, by kind, each sorted. */
export function publicNamesOf(text: string, file: string): PublicNames {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const values: string[] = [];
  const types: string[] = [];
  const isExported = (node: ts.HasModifiers): boolean =>
    ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
    false;
  for (const statement of source.statements) {
    if (
      ts.isExportAssignment(statement) ||
      (ts.canHaveModifiers(statement) &&
        ts
          .getModifiers(statement)
          ?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword))
    ) {
      // A default export has no name of its own; the runtime side would list
      // `default`, so the reader refuses rather than disagree with it.
      throw new Error(`${file}: a default export is not a listable public name`);
    }
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause === undefined) {
        // `export * from` hides the set: no reader of this text can list it.
        throw new Error(`${file}: \`export *\` makes the public names unreadable`);
      }
      if (ts.isNamespaceExport(clause)) {
        throw new Error(`${file}: \`export * as\` is not a listable barrel form`);
      }
      for (const element of clause.elements) {
        const name = element.name.text;
        (statement.isTypeOnly || element.isTypeOnly ? types : values).push(name);
      }
      continue;
    }
    if (ts.isVariableStatement(statement) && isExported(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          throw new Error(`${file}: an exported destructuring cannot be listed by name`);
        }
        values.push(declaration.name.text);
      }
      continue;
    }
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      isExported(statement) &&
      statement.name !== undefined
    ) {
      values.push(statement.name.text);
      continue;
    }
    if (ts.isEnumDeclaration(statement) && isExported(statement)) {
      values.push(statement.name.text);
      continue;
    }
    if (
      (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) &&
      isExported(statement)
    ) {
      types.push(statement.name.text);
    }
  }
  return { values: [...values].sort(), types: [...types].sort() };
}

function readEntry(entry: string): PublicNames {
  const file = ENTRIES[entry];
  if (file === undefined) throw new Error(`no source for entry ${entry}`);
  return publicNamesOf(readFileSync(new URL(file, import.meta.url), "utf8"), file);
}

describe("the public names of each entry are the snapshot's", () => {
  it("the snapshot lists the two entries the manifest exposes, and no other", () => {
    expect(Object.keys(snapshot).sort()).toEqual(Object.keys(ENTRIES).sort());
    expect(Object.keys(LOADERS).sort()).toEqual(Object.keys(ENTRIES).sort());
    for (const names of Object.values(snapshot)) {
      // Sorted and unique: a hand edit that breaks either is visible here, not as a false mismatch.
      expect(names.values).toEqual([...new Set(names.values)].sort());
      expect(names.types).toEqual([...new Set(names.types)].sort());
    }
  });

  it.each(Object.keys(ENTRIES))("%s: the barrel's text publishes exactly the snapshot", (entry) => {
    const expected = (snapshot as Record<string, PublicNames>)[entry];
    expect(expected).toBeDefined();
    expect(readEntry(entry)).toEqual(expected);
  });

  it.each(Object.keys(ENTRIES))(
    "%s: the runtime module has exactly the snapshot's values",
    async (entry) => {
      const expected = (snapshot as Record<string, PublicNames>)[entry];
      const load = LOADERS[entry];
      expect(load).toBeDefined();
      const loaded = await load?.();
      expect(Object.keys(loaded ?? {}).sort()).toEqual(expected?.values);
    },
  );
});

describe("the reader", () => {
  it("lists direct declarations and skips what is not exported", () => {
    expect(
      publicNamesOf(
        "export const v = 1;\nexport function f() {}\nexport class C {}\nexport interface I {}\nexport type T = 1;\nexport enum E { A }\nconst hidden = 2;\ninterface Hidden {}",
        "d.ts",
      ),
    ).toEqual({ values: ["C", "E", "f", "v"], types: ["I", "T"] });
  });

  it("refuses a barrel it cannot list", () => {
    expect(() => publicNamesOf('export * from "./x";', "s.ts")).toThrow(/export \*/);
    expect(() => publicNamesOf('export * as ns from "./x";', "n.ts")).toThrow(/export \* as/);
    expect(() => publicNamesOf("export const { a } = o;", "o.ts")).toThrow(/destructuring/);
    expect(() => publicNamesOf("export default 1;", "e.ts")).toThrow(/default export/);
    expect(() => publicNamesOf("export default function f() {}", "f.ts")).toThrow(/default export/);
  });
});
