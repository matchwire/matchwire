import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMITS_UNREADABLE_REASON,
  PULL_COMMITS_PAGE,
  READER_PATCH_REASON,
  READER_PATCH_TRAILER,
  readerPatchRefusal,
} from "./approval-convention.mjs";

// docs/decisions/0209: the maintainer merges a pull request that carries an
// update reader's patch. The merge paths and the watcher ask this one rule.
const commitsOf = (...messages) => messages.map((message) => ({ commit: { message } }));

test("a commit with the trailer at a line's start refuses the pull request; a mention does not", () => {
  const patch = `fix(deps): apply (#1)\n\n${READER_PATCH_TRAILER} sha256:0\nUpdate-Reader-Run: 7\n`;
  assert.equal(readerPatchRefusal(commitsOf("chore: one", patch)), READER_PATCH_REASON);
  assert.equal(
    readerPatchRefusal(commitsOf(`docs: say what ${READER_PATCH_TRAILER} means`, "fix: two")),
    null,
  );
});

test("commits that are not read whole on one page refuse the pull request", () => {
  const full = commitsOf(...Array.from({ length: PULL_COMMITS_PAGE }, () => "chore: one"));
  for (const commits of [undefined, { message: "Not Found" }, [], full, [{ sha: "a" }]])
    assert.equal(readerPatchRefusal(commits), COMMITS_UNREADABLE_REASON, JSON.stringify(commits));
  assert.equal(readerPatchRefusal(full.slice(1)), null);
});
