// The wire-format contract with `@matchwire/evals`: the evals package's
// `quality-github-identity.test.ts` spells the same literals for its own copy,
// so the format can only change when both suites change together.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubOwnerId, matchesGitHubIssue, parseGitHubOwnerId } from "./github-issue-identity.ts";

const ref = { repositoryId: 11, id: 101, number: 1 };
const issue = {
  id: 101,
  number: 1,
  repository_url: "https://api.github.com/repos/org/repo",
  url: "https://api.github.com/repos/org/repo/issues/1",
};

test("githubOwnerId spells github:<repositoryId>:<id>:<number> — the same wire format @matchwire/evals pins in quality-github-identity.test.ts", () => {
  assert.equal(githubOwnerId(ref), "github:11:101:1");
});

test("parseGitHubOwnerId round-trips the format and refuses zero, a leading zero, another key and trailing bytes", () => {
  assert.deepEqual(parseGitHubOwnerId("github:11:101:1"), ref);
  assert.deepEqual(parseGitHubOwnerId(githubOwnerId(ref)), ref);
  for (const bad of [
    "github:0:1:1",
    "github:01:1:1",
    "OLD-1",
    "github:11:101:1\n",
    "github:11:101:1x",
  ])
    assert.equal(parseGitHubOwnerId(bad), null);
});

test("matchesGitHubIssue is true for the native issue the key names and false on each field alone", () => {
  const scoped = { ...ref, repository: "org/repo" };
  assert.equal(matchesGitHubIssue(issue, scoped), true);
  assert.equal(matchesGitHubIssue({ ...issue, pull_request: {} }, scoped), false);
  assert.equal(matchesGitHubIssue({ ...issue, id: 102 }, scoped), false);
  assert.equal(matchesGitHubIssue({ ...issue, number: 2 }, scoped), false);
  assert.equal(
    matchesGitHubIssue(
      { ...issue, repository_url: "https://api.github.com/repos/org/other" },
      scoped,
    ),
    false,
  );
  assert.equal(
    matchesGitHubIssue({ ...issue, url: "https://api.github.com/repos/org/repo/issues/2" }, scoped),
    false,
  );
});
