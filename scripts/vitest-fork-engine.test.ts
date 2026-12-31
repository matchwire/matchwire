import assert from "node:assert/strict";
import { test } from "node:test";
import { forkEngineArgs } from "../vitest.base.ts";

test("V8 13.6 starts a fork without Sparkplug, whichever Node patch carries it", () => {
  assert.deepEqual(forkEngineArgs("13.6.233.17-node.37"), ["--no-sparkplug"]);
  assert.deepEqual(forkEngineArgs("13.6.233.17-node.53"), ["--no-sparkplug"]);
});

test("every other engine line adds nothing — the prefix ends at the dot", () => {
  assert.deepEqual(forkEngineArgs("12.4.254.21-node.56"), []);
  assert.deepEqual(forkEngineArgs("14.6.202.34-node.40"), []);
  assert.deepEqual(forkEngineArgs("13.60.1"), []);
});
