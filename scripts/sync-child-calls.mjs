// Reading every synchronous child call in the repository's JavaScript and
// TypeScript, for the rule in docs/decisions/0178: a call that waits for a
// child synchronously and hands it stdin (`input`) writes `timeout` in the
// same options object. A test's time limit never ends a body blocked in such a
// call, so the call's own timeout is the only thing that ends a stall.
//
// The walk is `readdirSync` from the repository root, pruning the directory
// names in SKIPPED_DIRS and every dot-directory; DOT_ROOTS are the
// dot-directories walked anyway. Each file is read with the TypeScript parser.
//
// What this reads, and what it does not:
// - A call is `spawnSync(…)`, `execFileSync(…)` or `execSync(…)` by name, as a
//   bare identifier or as a property (`childProcess.spawnSync(…)`,
//   `childProcess["spawnSync"](…)`), through parentheses and type assertions
//   around the callee, and an import or destructuring that renames one of the
//   three (`import { execFileSync as real }`) is followed inside its file.
// - `input` and `timeout` are read from the options object literal written at
//   the call. Options that arrive as a variable, a spread argument, a spread
//   inside the literal or a key computed at run time are not followed: such a
//   call is reported as `opaque`, and the caller holds a per-file ledger of
//   them.
// - In a two-argument `spawnSync(cmd, x)` or `execFileSync(cmd, x)`, an array
//   literal `x` is the argument list; any `x` that is not a literal could be
//   the options, so the call is `opaque` too.
// - A call that reaches one of the three some other way is not seen: a wrapper
//   or a plain assignment under another name, a re-export from another module,
//   `.call` / `.apply` / `.bind`, the function passed as a value. Neither is
//   a child that reads stdin when the call passes no `input`, nor a `timeout`
//   whose value turns the timeout off.
//
// Deliberately not a test file: two suites import it.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { readFileIfPresent } from "./sweep-fs.mjs";

export const SYNC_CHILD_CALLS = ["spawnSync", "execFileSync", "execSync"];
export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/** Directory names no walk descends into; every dot-directory is pruned as well. */
export const SKIPPED_DIRS = ["node_modules", "dist", "build", "coverage"];
/** Dot-directories walked anyway: the hook scripts in the apm package, and the copies apm deploys. */
export const DOT_ROOTS = [
  "harness/.apm/hooks/scripts",
  ".claude/hooks/harness/scripts",
  ".codex/hooks/harness/scripts",
];

const NAMES = new Set(SYNC_CHILD_CALLS);
const MENTIONS = new RegExp(SYNC_CHILD_CALLS.join("|"));

/** Every source file under `root`, repository-relative with `/`, sorted. */
export function walkSources(root) {
  const out = [];
  const visit = (rel) => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch (error) {
      // A directory a sibling process removed mid-walk has no files to judge.
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.includes(entry.name) || entry.name.startsWith(".")) continue;
        visit(path);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
        out.push(path);
      }
    }
  };
  visit("");
  for (const dotRoot of DOT_ROOTS) visit(dotRoot);
  return out.sort();
}

const keyOf = (name) => {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return null;
};

/** `node` without the parentheses, type assertions and `!` wrapped around it. */
function bare(node) {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isNonNullExpression(inner) ||
    ts.isTypeAssertionExpression(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

/**
 * The argument that holds the options, or null when the call passes none: the
 * third, or a second that is not an argument list (`execSync` takes its
 * options second, and the other two may leave the list out).
 */
function optionsArgument(args) {
  if (args.length >= 3) return args[2];
  const second = args[1];
  return second && !ts.isArrayLiteralExpression(second) ? second : null;
}

/**
 * The synchronous child calls written in `text`, in source order:
 * `{ file, line, name, input, timeout, opaque }`. Throws when the TypeScript
 * parser reports a syntax error — a file that cannot be read is never "no
 * calls".
 */
export function syncChildCalls(file, text) {
  if (!MENTIONS.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length > 0) {
    const first = source.parseDiagnostics[0];
    const { line } = source.getLineAndCharacterOfPosition(first.start ?? 0);
    throw new Error(
      `${file}:${line + 1}: the TypeScript parser cannot read this file: ${ts.flattenDiagnosticMessageText(first.messageText, " ")}`,
    );
  }
  // Local names an import or a destructuring gave one of the three.
  const renamed = new Map();
  const collect = (node) => {
    if (
      (ts.isImportSpecifier(node) || ts.isBindingElement(node)) &&
      node.propertyName &&
      ts.isIdentifier(node.name)
    ) {
      const original = keyOf(node.propertyName);
      if (NAMES.has(original)) renamed.set(node.name.text, original);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const calls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = bare(node.expression);
      const written = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ts.isElementAccessExpression(callee) &&
              ts.isStringLiteralLike(callee.argumentExpression)
            ? callee.argumentExpression.text
            : null;
      const name = NAMES.has(written) ? written : renamed.get(written);
      if (name) {
        const args = [...node.arguments];
        const options = args.some(ts.isSpreadElement) ? undefined : optionsArgument(args);
        let input = false;
        let timeout = false;
        // `undefined` here is a spread argument: where the options sit is unknown.
        let opaque = options === undefined;
        if (options && ts.isObjectLiteralExpression(options)) {
          for (const property of options.properties) {
            const key = keyOf(property.name);
            // A spread, or a key computed at run time, may be `input`.
            if (ts.isSpreadAssignment(property) || key === null) opaque = true;
            if (key === "input") input = true;
            if (key === "timeout") timeout = true;
          }
        } else if (options) {
          opaque = true;
        }
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        calls.push({ file, line: line + 1, name, input, timeout, opaque });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

export function walkSyncChildCalls(root) {
  const calls = [];
  for (const file of walkSources(root)) {
    const text = readFileIfPresent(join(root, file));
    if (text !== null) calls.push(...syncChildCalls(file, text));
  }
  return calls;
}

/**
 * What breaks the rule among `calls`, one message per finding. `opaqueLedger`
 * maps a file to the number of opaque calls it is allowed to carry.
 */
export function judgeSyncChildCalls(calls, opaqueLedger) {
  const findings = [];
  for (const call of calls) {
    if (call.input && !call.timeout) {
      findings.push(
        `${call.file}:${call.line}: ${call.name} hands the child stdin (\`input\`) without \`timeout\` in the same options object — write the timeout at the call (docs/decisions/0178)`,
      );
    }
  }
  const counted = new Map();
  for (const call of calls) {
    if (call.opaque) counted.set(call.file, [...(counted.get(call.file) ?? []), call.line]);
  }
  for (const [file, lines] of counted) {
    const allowed = opaqueLedger[file];
    if (allowed === undefined) {
      findings.push(
        `${file}:${lines.join(",")}: the options of this synchronous child call are not written at the call (a variable or a spread), so \`input\` cannot be read here — write the options object at the call, or read the call and add the file to the ledger with the reason no \`input\` travels without a timeout`,
      );
    } else if (allowed !== lines.length) {
      findings.push(
        `${file}: ${lines.length} synchronous child calls with options not written at the call (lines ${lines.join(",")}); the ledger says ${allowed} — read the changed call and correct the ledger`,
      );
    }
  }
  for (const [file, allowed] of Object.entries(opaqueLedger)) {
    if (!counted.has(file)) {
      findings.push(
        `${file}: the ledger says ${allowed} synchronous child calls with options not written at the call, and the file has none — remove the row`,
      );
    }
  }
  return findings;
}
