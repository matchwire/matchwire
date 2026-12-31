import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const PACKAGE_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const GENERATE = "fumadocs-mdx";

/** The commands of a script line and the operator that follows each (`""` after the last). */
function commandsOf(script: string): { words: string[]; operator: string }[] {
  const parts = script.split(/(&&|\|\||;|\||&)/);
  const commands: { words: string[]; operator: string }[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const words = (parts[index] ?? "").trim().split(/\s+/).filter(Boolean);
    // Leading `NAME=value` words set the environment of the command after them.
    while (words[0] !== undefined && /^\w+=/.test(words[0])) words.shift();
    commands.push({ words, operator: parts[index + 1] ?? "" });
  }
  return commands;
}

/** Whether the line names `next build` at all, however it is joined to the rest. */
function namesNextBuild(script: string): boolean {
  return /(^|[^\w-])next\s+build(?![\w-])/.test(script);
}

/**
 * Whether every `next build` on the line starts only after `fumadocs-mdx`
 * has exited 0: the generator is an earlier command, and every operator up to
 * `next build` is `&&`, so nothing before it can fail or be skipped and still
 * let the build start.
 */
function generatesBeforeEveryNextBuild(script: string): boolean {
  const commands = commandsOf(script);
  const builds = commands.flatMap(({ words }, index) =>
    words[0] === "next" && words[1] === "build" ? [index] : [],
  );
  if (builds.length === 0) return false;
  return builds.every((build) => {
    const before = commands.slice(0, build);
    return (
      before.some(({ words }) => words.length === 1 && words[0] === GENERATE) &&
      before.every(({ operator }) => operator === "&&")
    );
  });
}

describe("the scripts that run next build", () => {
  const scripts: Record<string, string> = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")).scripts;
  const building = Object.entries(scripts).filter(([, script]) => namesNextBuild(script));

  test("there is one to hold, and `build` is among them", () => {
    assert.ok(building.length > 0, "no script of apps/docs/package.json names `next build`");
    assert.ok(
      building.some(([name]) => name === "build"),
      "`build` no longer names `next build`",
    );
  });

  for (const [name, script] of building) {
    test(`\`${name}\` generates .source before next build starts`, () => {
      assert.ok(
        generatesBeforeEveryNextBuild(script),
        `\`${name}\` is \`${script}\` — write \`${GENERATE} && next build\`: createMDX() does not wait for .source`,
      );
    });
  }
});

/**
 * Every `node … --test` the `test:unit` line spells carries the lane's limit
 * on one test. The waits on a started server have their own shorter ends
 * (`scripts/test-server.mts`); this is what ends a test that waits anywhere
 * else, so the command — and the gate that runs it — finishes red instead of
 * not finishing. Ten minutes, because a value near a healthy test's duration
 * turns a busy machine's slow run into a failure.
 */
const LANE_LIMIT = "--test-timeout=600000";

/** What each `node … --test` of a script line passes node, from the word after `node` on. */
const testRuns = (script: string) =>
  commandsOf(script)
    .filter(({ words }) => words.includes("node") && words.includes("--test"))
    .map(({ words }) => words.slice(words.indexOf("node") + 1));

/**
 * Whether the line runs tests through node, and every such command carries
 * the limit among node's own options: node reads no option after the first
 * file, and hands the rest to the tests.
 */
function everyTestRunIsLimited(script: string): boolean {
  const runs = testRuns(script);
  const options = (passed: string[]) => {
    const firstFile = passed.findIndex((word) => !word.startsWith("-"));
    return firstFile === -1 ? passed : passed.slice(0, firstFile);
  };
  return runs.length > 0 && runs.every((passed) => options(passed).includes(LANE_LIMIT));
}

describe("the unit lane ends a test that never ends", () => {
  const scripts: Record<string, string> = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")).scripts;

  test(`every \`node --test\` of \`test:unit\` carries ${LANE_LIMIT}`, () => {
    const script = scripts["test:unit"] ?? "";
    assert.equal(testRuns(script).length, 2, `\`test:unit\` is \`${script}\``);
    assert.ok(everyTestRunIsLimited(script), `\`test:unit\` is \`${script}\``);
  });
});
