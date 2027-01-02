// update-reader/PROMPT.md against the two things it restates: the commands of
// CI's check lanes, and the paths and limits `update-apply.mjs` holds a patch
// to. The procedure tells an agent which failed command to run again and
// which files a repair may leave changed; when it names fewer commands than
// CI runs, or other paths than the applying step takes, the agent declines an
// update it could have repaired, or writes a patch that is then refused, and
// no check fails. Both documents are read with their own parsers.
//
// This suite reads `.github/workflows/ci.yml`, which does not start the
// harness lane, so it runs on every pull request (scripts/test-lanes.mjs). It
// is needed for as long as the procedure names commands and paths.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parse as parseYaml } from "yaml";
import {
  ALLOWED_FILES,
  ALLOWED_TREES,
  APPLY_PATCH_MAX_BYTES,
  APPLY_PATCH_MAX_PATHS,
  pathAllowed,
  REFUSED_NAME,
  REFUSED_PACKAGES,
} from "./update-apply.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const procedure = fromMarkdown(read("../update-reader/PROMPT.md"));
const workflow = parseYaml(read("../../../.github/workflows/ci.yml"));

/** The lanes whose commands need no database and no browser of their own job. */
const LANES = ["check-rest", "check-backend"];
const COMMANDS_HEADING = "Which commands run here";
const PATHS_HEADING = "What a patch may change";

const textOf = (node) => node.value ?? (node.children ?? []).map(textOf).join("");

/** The nodes under the heading `title`, up to the next heading of its depth or above. */
function section(title) {
  const start = procedure.children.findIndex(
    (node) => node.type === "heading" && textOf(node) === title,
  );
  assert.notEqual(start, -1, `the procedure has no heading "${title}"`);
  const { depth } = procedure.children[start];
  const rest = procedure.children.slice(start + 1);
  const end = rest.findIndex((node) => node.type === "heading" && node.depth <= depth);
  return end === -1 ? rest : rest.slice(0, end);
}

/** The text of every code span inside `node`, in its order. */
function spans(node) {
  if (node.type === "inlineCode") return [node.value];
  return (node.children ?? []).flatMap(spans);
}

/**
 * The commands of a lane: its steps that are a `run` and nothing else. A named
 * step installs a tool for the steps after it and is no check.
 */
function laneCommands(lane) {
  const steps = workflow.jobs?.[lane]?.steps;
  assert.ok(Array.isArray(steps), `ci.yml has no job ${lane} with steps`);
  return steps
    .filter((step) => typeof step.run === "string" && step.name === undefined)
    .map((step) => step.run.trim());
}

test("the two lists of commands are together the commands of CI's check lanes, in CI's order", () => {
  const blocks = section(COMMANDS_HEADING).filter(
    (node) => node.type === "code" && node.lang === "sh",
  );
  assert.equal(blocks.length, 2, "one list of commands that run here and one that cannot");
  const [runsHere, cannotRunHere] = blocks.map((block) => block.value.split("\n"));
  const ci = LANES.flatMap(laneCommands);
  assert.ok(ci.length > 0);
  assert.equal(new Set(ci).size, ci.length, "ci.yml runs a command twice");
  for (const command of cannotRunHere) {
    assert.ok(ci.includes(command), `"${command}" cannot run here and is no command of CI`);
  }
  // Every command of CI is in exactly one list, and the first list keeps CI's order.
  assert.deepEqual(
    runsHere,
    ci.filter((command) => !cannotRunHere.includes(command)),
  );
});

test("the paths and limits of a patch are the ones the applying step holds it to", () => {
  const list = section(PATHS_HEADING).find((node) => node.type === "list");
  assert.ok(list, "the procedure lists what a patch may change");
  const [files, trees, refused, elsewhere, limits] = list.children;
  assert.equal(list.children.length, 5);
  assert.deepEqual(spans(files), [...ALLOWED_FILES]);
  assert.deepEqual(
    spans(trees),
    ALLOWED_TREES.map((tree) => `${tree}/<name>/`),
  );
  assert.deepEqual(spans(refused), [
    ...REFUSED_PACKAGES.map((directory) => `${directory}/`),
    REFUSED_NAME.source,
  ]);
  assert.equal(REFUSED_NAME.flags, "i", "the procedure says: in any letter case");
  // What the procedure calls out as refused is refused.
  for (const named of spans(elsewhere)) {
    const path = named.endsWith("/") ? `${named}a/file.ts` : named;
    assert.equal(pathAllowed(path), false, path);
  }
  const words = textOf(limits);
  assert.ok(words.includes(`${APPLY_PATCH_MAX_PATHS} paths`), words);
  assert.ok(words.includes(`${APPLY_PATCH_MAX_BYTES.toLocaleString("en-US")} bytes`), words);
});
