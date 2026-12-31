// worktree-create.mjs strips .env blocks and ee-dev.mjs writes them.
// worktree-create.test.mjs checks that the harness includes the readers
// by walking the imports from worktree-create.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ENV_BLOCK_END,
  ENV_BLOCK_START,
  ENV_VARIABLES,
  handWrittenEnvLines,
  hasEnvBlock,
  stripEnvBlock,
} from "./env-block.mjs";

/** The block as `just ee-dev` writes it for `/root`, trailing newline included. */
const BLOCK = `${ENV_BLOCK_START}\nMW_EE_MODULE=/root/apps/backend/node_modules/@matchwire/ee/dist/index.js\nMW_EE_WEB_MODULE=/root/apps/web/node_modules/@matchwire/ee/web/index.mjs\n${ENV_BLOCK_END}\n`;
const withBlock = `A=1\n${BLOCK}`;

test("strip takes exactly the block with its trailing newline, and nothing from a file without one", () => {
  assert.deepEqual(stripEnvBlock(withBlock), { text: "A=1\n", hadBlock: true });
  assert.deepEqual(stripEnvBlock("A=1\n"), { text: "A=1\n", hadBlock: false });
  assert.deepEqual(stripEnvBlock(`B=2\n${BLOCK}C=3\n`), { text: "B=2\nC=3\n", hadBlock: true });
  assert.equal(hasEnvBlock(withBlock), true);
  assert.equal(hasEnvBlock("A=1\n"), false);
});

test("a missing end marker runs to the last line; a stray end marker is left alone", () => {
  assert.deepEqual(stripEnvBlock(`A=1\n${ENV_BLOCK_START}\nMW_EE_MODULE=/x\n`), {
    text: "A=1",
    hadBlock: true,
  });
  const stray = `A=1\n${ENV_BLOCK_END}\n`;
  assert.deepEqual(stripEnvBlock(stray), { text: stray, hadBlock: false });
  assert.equal(hasEnvBlock(stray), false);
  // The marker is a whole line, never a substring of one.
  assert.equal(hasEnvBlock(`#${ENV_BLOCK_START}\n`), false);
});

test("hand-written MW_EE_* lines are seen only outside the block, numbered as in the file", () => {
  assert.deepEqual(ENV_VARIABLES, ["MW_EE_MODULE", "MW_EE_WEB_MODULE"]);
  assert.deepEqual(handWrittenEnvLines(withBlock), []);
  assert.deepEqual(handWrittenEnvLines(`MW_EE_WEB_MODULE=/x\n${withBlock}`), [
    { line: "MW_EE_WEB_MODULE=/x", number: 1 },
  ]);
  // Numbered as in the file, a hand-written line below the block included.
  assert.deepEqual(handWrittenEnvLines(`${withBlock}MW_EE_MODULE=/y\n`), [
    { line: "MW_EE_MODULE=/y", number: 6 },
  ]);
  assert.deepEqual(handWrittenEnvLines("MW_EE_MODULE=/z\nOTHER=1\n"), [
    { line: "MW_EE_MODULE=/z", number: 1 },
  ]);
});
