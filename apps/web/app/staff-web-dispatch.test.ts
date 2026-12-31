import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { coreRoutes } from "./routes";
import { type ModuleEntrances, readModuleEntrances } from "./testing/route-dispatch";
import { readRouteTable } from "./testing/route-entrances";
import {
  COMPARED_VALUE_FIELDS,
  DISCRIMINANT_FIELDS,
  UNREAD_DISPATCH,
} from "./testing/staff-web-dispatch";
import { STAFF_WEB_ROUTE_SIDES } from "./testing/staff-web-route-sides";

/**
 * How the staff-side actions branch, held as a set (ADR-0149's census needs
 * the branches before it can class them), database-free: every staff-side
 * module exports its entrances in the one form the dispatch reader follows,
 * the fields an action compares with a string are the two discriminants and
 * a named list, and every module whose dispatch the reader cannot follow is
 * in a named ledger with a test of its own.
 *
 * What this file does not see: which class a branch belongs to, and a branch
 * chosen where the dispatch reader does not look — its file header lists
 * those (a form handed whole to another module, iterated, or not a form at
 * all, among them).
 */

const appRoot = dirname(fileURLToPath(import.meta.url));
const items = readRouteTable(coreRoutes);
const staffFiles = [
  ...new Set(
    items.filter((item) => STAFF_WEB_ROUTE_SIDES[item.id] === "staff").map((item) => item.file),
  ),
].sort();
const sourceOf = (file: string) => readFileSync(join(appRoot, file), "utf8");
const read = new Map<string, ModuleEntrances>(
  staffFiles.map((file) => [file, readModuleEntrances(file, sourceOf(file), DISCRIMINANT_FIELDS)]),
);
const comparedBy = (file: string) =>
  DISCRIMINANT_FIELDS.flatMap((field) => read.get(file)?.actionDispatch?.compared[field] ?? []);

/** A module-level `const NAME = [..strings..]`, read off the syntax tree. */
function stringListNamed(file: string, name: string): string[] | undefined {
  const source = ts.createSourceFile(file, sourceOf(file), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue;
      let value = declaration.initializer;
      while (value !== undefined && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value))) {
        value = value.expression;
      }
      if (value === undefined || !ts.isArrayLiteralExpression(value)) return undefined;
      return value.elements.map((element) =>
        ts.isStringLiteralLike(element) ? element.text : "<not a string>",
      );
    }
  }
  return undefined;
}

/** Whether a module's code names an identifier (a comment or a string naming it does not count). */
function namesIdentifier(file: string, name: string): boolean {
  const source = ts.createSourceFile(file, sourceOf(file), ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name && !ts.isImportSpecifier(node.parent)) {
      found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("how the staff-side actions branch", () => {
  it("the walk reads the modules (a sweep over nothing proves nothing)", () => {
    expect(staffFiles.length).toBeGreaterThan(50);
    const dispatching = staffFiles.filter((file) => comparedBy(file).length > 0);
    expect(dispatching.length).toBeGreaterThan(20);
    expect(dispatching.flatMap(comparedBy).length).toBeGreaterThan(100);
    expect(comparedBy("routes/pipeline-candidacy.tsx")).toContain("transition");
    expect(comparedBy("routes/job-brief.tsx")).toContain("publish");
  });

  it("every staff-side module exports its loader and its action as a declared function", () => {
    const otherForms = staffFiles.filter((file) => {
      const entrances = read.get(file);
      return entrances?.loader === "other" || entrances?.action === "other";
    });
    expect(otherForms).toEqual([]);
  });

  it("the fields an action compares with a string are the discriminants and, module by module, the named value fields", () => {
    const found: Record<string, string[]> = {};
    for (const file of staffFiles) {
      const fields = Object.keys(read.get(file)?.actionDispatch?.compared ?? {}).filter(
        (field) => !(DISCRIMINANT_FIELDS as readonly string[]).includes(field),
      );
      if (fields.length > 0) found[file] = fields;
    }
    expect(found).toEqual(COMPARED_VALUE_FIELDS);
  });

  it("no staff-side action asks only whether a field was sent, or takes a form as a whole", () => {
    // Either would choose a branch without a value the reader can compare.
    const found = staffFiles.flatMap((file) => {
      const dispatch = read.get(file)?.actionDispatch;
      return [...(dispatch?.presence ?? []), ...(dispatch?.enumerated ?? [])].map(
        (use) => `${file}: ${use}`,
      );
    });
    // The one use the reader names is an array's index pairs, not a form's fields.
    expect(found).toEqual(["routes/decisions.tsx: input.declineSlotIds.entries()"]);
  });

  it("the modules whose dispatch the reader cannot follow are exactly the ledger", () => {
    const handedOut = staffFiles.filter(
      (file) => (read.get(file)?.actionDispatch?.unread.length ?? 0) > 0,
    );
    const registeredTwice = staffFiles.filter(
      (file) => items.filter((item) => item.file === file).length > 1,
    );
    expect(Object.keys(UNREAD_DISPATCH).sort()).toEqual(
      [...new Set([...handedOut, ...registeredTwice])].sort(),
    );
  });
});

describe("the ledger of dispatch the reader cannot follow", () => {
  const entries = Object.entries(UNREAD_DISPATCH);

  it.each(
    entries.flatMap(([file, entry]) => (entry.shape === "edition_seam" ? [{ file, entry }] : [])),
  )(
    "$file hands its discriminant to the edition seam and nowhere else, and its own values are the names it reserves",
    ({ file, entry }) => {
      expect(read.get(file)?.actionDispatch?.unread).toEqual(["handed to findRouteIntent"]);
      // The names the module reserves against an added intent are its own branches.
      const reserved = stringListNamed(file, "CORE_INTENTS") ?? [];
      const compared = comparedBy(file);
      expect(compared.filter((value) => !reserved.includes(value))).toEqual([]);
      expect(reserved.filter((value) => !compared.includes(value))).toEqual(
        entry.declaredNotCompared,
      );
    },
  );

  it.each(
    entries.flatMap(([file, entry]) => (entry.shape === "two_arms" ? [{ file, entry }] : [])),
  )(
    "$file is registered under exactly its two ids, chooses the arm by the path, and builds the staff arm from the schema's vocabulary",
    ({ file, entry }) => {
      expect(
        items
          .filter((item) => item.file === file)
          .map((item) => item.id)
          .sort(),
      ).toEqual([...entry.ids].sort());
      expect(read.get(file)?.actionDispatch?.unread).toEqual([]);
      expect(namesIdentifier(file, "isStaffDecisionsRequest")).toBe(true);
      expect(namesIdentifier(file, entry.staffVocabulary)).toBe(true);
    },
  );
});

describe("the dispatch reader", () => {
  const entrances = (content: string) => readModuleEntrances("probe.tsx", content, ["_action"]);
  const action = (body: string, rest = "") =>
    entrances(`export async function action({ request }) {
      const form = await request.formData();
      ${body}
    }
    ${rest}`).actionDispatch;

  it("tells a declared function from every other way of exporting an entrance", () => {
    expect(entrances(`export async function loader() {}`)).toMatchObject({
      loader: "function",
      action: "absent",
    });
    expect(entrances(`export const action = async () => {};`).action).toBe("other");
    expect(entrances(`export { action } from "./x";`).action).toBe("other");
    expect(entrances(`const run = () => {}; export { run as action };`).action).toBe("other");
    expect(entrances(`export * from "./x";`)).toMatchObject({ loader: "other", action: "other" });
    expect(entrances(`export const { action } = make();`).action).toBe("other");
    expect(entrances(`export const [action] = make();`).action).toBe("other");
    expect(entrances(`export const { a: { action } } = make();`).action).toBe("other");
    expect(entrances(`export class action {}`).action).toBe("other");
    expect(entrances(`function action() {}`).action).toBe("absent");
  });

  it("reads a value compared directly, under a name, under a second name, and in a `switch`", () => {
    expect(action(`if (form.get("_action") === "a") return 1;`)?.compared).toEqual({
      _action: ["a"],
    });
    expect(
      action(`const op = String(form.get("_action") ?? "");
        if (op === "a" || "b" === op) return 1;
        if (op !== "c") return 2;`)?.compared,
    ).toEqual({ _action: ["a", "b", "c"] });
    expect(
      action(`const raw = form.get("_action");
        const op = typeof raw === "string" ? raw.trim() : "";
        const again = op;
        switch (again) { case "a": case "b": return 1; default: return 2; }`)?.compared,
    ).toEqual({ _action: ["a", "b"] });
  });

  it("follows a value into a function of the same module, and reads a function the action calls whatever it is handed", () => {
    expect(
      action(
        `const op = form.get("_action");
         if (isFactOp(op)) return 1;
         return save(form);`,
        `function isFactOp(value) { return value === "add" || value === "update"; }
         const save = (form) => (form.get("_action") === "save" ? 1 : 2);
         function neverCalled(form) { return form.get("_action") === "ghost"; }`,
      )?.compared,
    ).toEqual({ _action: ["add", "save", "update"] });
  });

  it("reads a function of the module that is handed on as a value instead of called", () => {
    expect(
      action(
        `return withStaff(request, handle);`,
        `async function handle(form) { return form.get("_action") === "wrapped"; }`,
      )?.compared,
    ).toEqual({ _action: ["wrapped"] });
  });

  it("names a field whose presence alone is asked, and a form taken as a whole", () => {
    const dispatch = action(`if (form.has("purge")) return 1;
      const { _action: op } = Object.fromEntries(form);
      for (const [name] of form.entries()) if (name === "x") return 2;
      return op;`);
    expect(dispatch?.presence).toEqual(["purge"]);
    expect(dispatch?.enumerated).toEqual(["Object.fromEntries(form)", "form.entries()"]);
  });

  it("keeps the loader's comparisons out of the action's", () => {
    const both = entrances(`
      export function loader({ request }) {
        return new URL(request.url).searchParams.get("tab") === "log";
      }
      export async function action({ request }) {
        return (await request.formData()).get("_action") === "a";
      }`);
    expect(both.loaderDispatch).toMatchObject({ compared: { tab: ["log"] }, fields: ["tab"] });
    expect(both.actionDispatch?.compared).toEqual({ _action: ["a"] });
  });

  it("keys a value read from two fields by the first, and names every field read", () => {
    const dispatch = action(`const op = String(form.get("_action") ?? form.get("verb") ?? "");
      if (op === "a") return form.getAll("jobIds");
      return form.get("slotId");`);
    expect(dispatch?.compared).toEqual({ _action: ["a"] });
    expect(dispatch?.fields).toEqual(["_action", "jobIds", "slotId", "verb"]);
  });

  it("does not take a presence test, an echo or another field's comparison for a branch", () => {
    const dispatch = action(`const op = form.get("_action");
      const kind = form.get("kind");
      if (op === "" || op === null || !op || typeof op !== "string") return { op };
      if (kind === "other" && KINDS.has(kind)) return { verb: op };
      return null;`);
    expect(dispatch?.compared).toEqual({ kind: ["other"] });
    expect(dispatch?.unread).toEqual([]);
  });

  it("reports a discriminant handed to another module's function, tested against a list, or compared with a name", () => {
    expect(action(`return findRouteIntent(slot, form.get("_action"), CORE);`)?.unread).toEqual([
      "handed to findRouteIntent",
    ]);
    expect(action(`const op = form.get("_action"); return VERBS.includes(op);`)?.unread).toEqual([
      "handed to VERBS.includes",
    ]);
    expect(action(`const op = form.get("_action"); if (op === SAVE) return 1;`)?.unread).toEqual([
      "op === SAVE",
    ]);
    expect(
      action(`switch (form.get("_action")) { case SAVE: return 1; default: return 2; }`)?.unread,
    ).toEqual(["case SAVE"]);
    expect(action(`const op = form.get("_action"); return handlers[op];`)?.unread).toEqual([
      "handlers[op]",
    ]);
    expect(action(`return form.getAll("_action").includes("a");`)?.unread).toEqual([
      "_action read with getAll",
    ]);
  });
});
