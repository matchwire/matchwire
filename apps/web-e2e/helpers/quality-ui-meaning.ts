import {
  locatorSchema,
  type SemanticLocator,
} from "../../backend/src/testing/quality-ui-contract.ts";
import assert from "node:assert/strict";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parseDocument } from "yaml";
import ts from "typescript";
import { z } from "zod";

function present<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

export {
  locatorSchema,
  type SemanticLocator,
} from "../../backend/src/testing/quality-ui-contract.ts";
export type ScreenNode = {
  role: string;
  name: string;
  text: string;
  ref?: string;
  href?: string;
  children: ScreenNode[];
};

/** Generated locator code is parsed, never evaluated. Only literal semantic chains survive. */
export function readLocator(code: string): SemanticLocator {
  assert.equal(ts.transpileModule(code, { reportDiagnostics: true }).diagnostics?.length ?? 0, 0);
  const file = ts.createSourceFile("locator.ts", code, ts.ScriptTarget.Latest, true);
  assert.equal(file.statements.length, 1);
  const statement = file.statements[0];
  assert.ok(statement && ts.isExpressionStatement(statement));
  const result: SemanticLocator = [];
  const visit = (node: ts.Expression) => {
    assert.ok(ts.isCallExpression(node));
    let method: string;
    if (ts.isIdentifier(node.expression)) method = node.expression.text;
    else {
      assert.ok(ts.isPropertyAccessExpression(node.expression));
      method = node.expression.name.text;
      if (
        !(ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "page")
      )
        visit(node.expression.expression);
    }
    assert.ok(
      method === "getByRole" || method === "getByLabel",
      `unsupported semantic locator method: ${method}`,
    );
    const [first, options] = node.arguments;
    assert.ok(first && ts.isStringLiteral(first) && node.arguments.length <= 2);
    let name = method === "getByLabel" ? first.text : "",
      exact = false;
    if (options) {
      assert.ok(ts.isObjectLiteralExpression(options));
      const seen = new Set<string>();
      for (const property of options.properties) {
        assert.ok(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name));
        const key = property.name.text;
        assert.ok(!seen.has(key));
        seen.add(key);
        if (key === "name" && method === "getByRole") {
          assert.ok(ts.isStringLiteral(property.initializer));
          name = property.initializer.text;
        } else {
          assert.equal(key, "exact");
          assert.equal(property.initializer.kind, ts.SyntaxKind.TrueKeyword);
          exact = true;
        }
      }
    }
    result.push({
      by: method === "getByRole" ? "role" : "label",
      role: method === "getByRole" ? first.text : "",
      name,
      exact,
    });
  };
  visit(statement.expression);
  return locatorSchema.parse(result);
}

/** Only the expected Markdown sections are read; code and diagnostics never reach the actor. */
export function readUpstreamText(value: unknown, kind: "snapshot" | "locator"): string {
  const result = z
    .object({
      isError: z.boolean().optional(),
      content: z
        .array(z.strictObject({ type: z.literal("text"), text: z.string().max(100_000) }))
        .length(1),
    })
    .parse(value);
  assert.ok(!result.isError);
  const root = fromMarkdown(present(result.content[0]).text);
  let section = "",
    output: string | undefined;
  for (const node of root.children) {
    if (node.type === "heading") {
      assert.equal(node.depth, 3);
      assert.equal(node.children.length, 1);
      const title = node.children[0];
      assert.ok(title?.type === "text");
      section = title.value;
      assert.ok((kind === "snapshot" ? ["Page", "Snapshot"] : ["Result"]).includes(section));
    } else if (kind === "snapshot" && section === "Page") assert.equal(node.type, "list");
    else if (kind === "snapshot" && section === "Snapshot") {
      assert.ok(node.type === "code" && node.lang === "yaml" && output === undefined);
      output = node.value;
    } else {
      assert.ok(
        kind === "locator" &&
          section === "Result" &&
          node.type === "paragraph" &&
          node.children.length === 1 &&
          node.children[0]?.type === "text" &&
          output === undefined,
      );
      output = node.children[0].value;
    }
  }
  assert.ok(output !== undefined);
  return output;
}

export function readScreen(yaml: string): ScreenNode[] {
  const document = parseDocument(yaml, { uniqueKeys: true });
  assert.equal(document.errors.length, 0);
  const input: unknown = document.toJS({ maxAliasCount: 0 });
  let count = 0;
  const read = (value: unknown, depth: number): ScreenNode[] => {
    assert.ok(Array.isArray(value) && depth < 25);
    return value.map((entry): ScreenNode => {
      assert.ok(++count < 1500);
      const entries =
        typeof entry === "string"
          ? [[entry, null]]
          : Object.entries(z.record(z.string().max(4000), z.unknown()).parse(entry));
      assert.equal(entries.length, 1);
      const [description, children] = present(entries[0]);
      if (description === "text") {
        assert.equal(typeof children, "string");
        return { role: "text", name: "", text: String(children), children: [] };
      }
      // ARIA descriptors are the scalar vocabulary embedded in the parsed YAML document.
      const match = /^([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?((?: \[[^\]]+\])*)$/.exec(
        String(description),
      );
      assert.ok(match);
      const role = present(match[1]),
        name = match[2] ? JSON.parse(match[2]) : "";
      let ref: string | undefined;
      for (const attribute of present(match[3]).matchAll(/\[([^\]]+)\]/g)) {
        if (/^ref=(?:f[0-9]+)?e[0-9]+$/.test(present(attribute[1])))
          ref = present(attribute[1]).slice(4);
        else
          assert.match(
            present(attribute[1]),
            /^(?:active|disabled|checked|unchecked|selected|expanded|collapsed|pressed|focused|aria-hidden|checked=mixed|pressed=mixed|invalid(?:=grammar|=spelling)?|cursor=pointer|level=[1-6])$/,
          );
      }
      let href: string | undefined;
      const descendants = Array.isArray(children)
        ? children.filter((child) => {
            if (
              child &&
              typeof child === "object" &&
              Object.keys(child).length === 1 &&
              ("/url" in child || "/placeholder" in child)
            ) {
              const key = "/url" in child ? "/url" : "/placeholder";
              assert.equal(typeof child[key], "string");
              if (key === "/url") href = child[key];
              return false;
            }
            return true;
          })
        : [];
      assert.ok(children === null || typeof children === "string" || Array.isArray(children));
      return {
        role,
        name,
        ref,
        href,
        text: typeof children === "string" ? children : "",
        children: read(descendants, depth + 1),
      };
    });
  };
  return read(input, 0);
}

export function resolveScreen(nodes: ScreenNode[], locator: SemanticLocator): ScreenNode {
  const named = (node: ScreenNode, step: SemanticLocator[number]) =>
    step.exact
      ? step.name === node.name
      : node.name.toLowerCase().includes(step.name.toLowerCase());
  const matches: ScreenNode[] = [];
  const walk = (rows: ScreenNode[], parents: ScreenNode[]) => {
    for (const row of rows) {
      const chain = [...parents, row];
      let position = 0;
      for (const node of chain) {
        const step = locator[position];
        if (step && (step.by === "label" || step.role === node.role) && named(node, step))
          position++;
      }
      const last = present(locator.at(-1));
      if (
        position === locator.length &&
        named(row, last) &&
        (last.by === "label" || row.role === last.role) &&
        row.ref
      )
        matches.push(row);
      walk(row.children, chain);
    }
  };
  walk(nodes, []);
  assert.equal(matches.length, 1, "ambiguous or missing UI target");
  return present(matches[0]);
}

/** Prefer the shortest unique semantic chain; raw refs never become replay locators. */
export function locateScreen(nodes: ScreenNode[], target: ScreenNode): SemanticLocator {
  const ancestry = (rows: ScreenNode[], parents: ScreenNode[]): ScreenNode[] | undefined => {
    for (const row of rows) {
      if (row === target) return parents;
      const found = ancestry(row.children, [...parents, row]);
      if (found) return found;
    }
    return undefined;
  };
  const parents = present(ancestry(nodes, []));
  const step = (node: ScreenNode): SemanticLocator[number] => ({
    by: "role",
    role: node.role,
    name: node.name,
    exact: true,
  });
  const search = (
    count: number,
    start: number,
    scope: SemanticLocator,
  ): SemanticLocator | undefined => {
    if (count === 0) {
      const locator = [...scope, step(target)];
      try {
        if (resolveScreen(nodes, locator).ref === target.ref) return locator;
      } catch {
        /* Another semantic scope may uniquely identify the same node. */
      }
      return undefined;
    }
    for (let i = start; i <= parents.length - count; i++) {
      const found = search(count - 1, i + 1, [...scope, step(present(parents[i]))]);
      if (found) return found;
    }
    return undefined;
  };
  for (let count = 0; count < 4; count++) {
    const found = search(count, 0, []);
    if (found) return locatorSchema.parse(found);
  }
  throw new Error("ambiguous or missing UI target");
}

/**
 * The nodes `locateScreen` returns a chain for. It tries the same scopes in the same order, but
 * weighs each one only against the nodes that share the target's role and name, by their ancestors.
 */
export function locatableScreen(nodes: ScreenNode[]): Set<ScreenNode> {
  type Seat = {
    node: ScreenNode;
    parents: ScreenNode[];
    path: number[];
    same: string;
  };
  const keys = new Map<string, number>();
  const key = (node: ScreenNode) => {
    const text = JSON.stringify([node.role, node.name]);
    const known = keys.get(text) ?? keys.size;
    keys.set(text, known);
    return known;
  };
  const rivals = new Map<number, Seat[]>();
  const walk = (rows: ScreenNode[], parents: ScreenNode[], path: number[]) => {
    const same = path.join();
    for (const row of rows) {
      const own = key(row);
      if (row.ref) {
        const seats = rivals.get(own) ?? [];
        seats.push({ node: row, parents, path, same });
        rivals.set(own, seats);
      }
      walk(row.children, [...parents, row], [...path, own]);
    }
  };
  walk(nodes, [], []);
  const found = new Set<ScreenNode>();
  for (const seats of rivals.values()) {
    const paths = new Map<string, { path: number[]; count: number }>();
    for (const seat of seats) {
      const entry = paths.get(seat.same) ?? { path: seat.path, count: 0 };
      entry.count++;
      paths.set(seat.same, entry);
    }
    for (const seat of seats) {
      // A rival under the very same ancestors answers to every scope this node could name.
      if (present(paths.get(seat.same)).count > 1) continue;
      const others = [...paths]
        .filter(([same]) => same !== seat.same)
        .map(([, entry]) => ({ path: entry.path, from: 0 }));
      const search = (
        count: number,
        start: number,
        alive: { path: number[]; from: number }[],
        scope: number[],
      ): number[] | undefined => {
        if (count === 0) return alive.length ? undefined : scope;
        // A later ancestor of a role and name already tried here opens no scope the earlier did not.
        const tried = new Set<number>();
        for (let i = start; i <= seat.path.length - count; i++) {
          const step = present(seat.path[i]);
          if (tried.has(step)) continue;
          tried.add(step);
          if (count === 1) {
            // The last step only asks whether any rival still answers; the one that did is asked first next time.
            const at = alive.findIndex((rival) => rival.path.indexOf(step, rival.from) >= 0);
            if (at < 0) return [...scope, i];
            if (at > 0) alive.unshift(...alive.splice(at, 1));
            continue;
          }
          const next: typeof alive = [];
          for (const rival of alive) {
            const at = rival.path.indexOf(step, rival.from);
            if (at >= 0) next.push({ path: rival.path, from: at + 1 });
          }
          const chain = search(count - 1, i + 1, next, [...scope, i]);
          if (chain) return chain;
        }
        return undefined;
      };
      for (let count = 0; count < 4; count++) {
        const scope = search(count, 0, others, []);
        if (!scope) continue;
        const chain = [...scope.map((i) => present(seat.parents[i])), seat.node];
        if (
          locatorSchema.safeParse(
            chain.map((node) => ({
              by: "role",
              role: node.role,
              name: node.name,
              exact: true,
            })),
          ).success
        )
          found.add(seat.node);
        break;
      }
    }
  }
  return found;
}
