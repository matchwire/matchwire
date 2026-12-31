// The wire-format contract with `@matchwire/harness`: the harness's
// `github-issue-identity.test.ts` spells the same literals for its own copy,
// so the format can only change when both suites change together.
import { expect, test } from "vitest";
import { githubOwnerId, matchesGitHubIssue, parseGitHubOwnerId } from "./quality-github-identity";

const ref = { repositoryId: 11, id: 101, number: 1 };
const issue = {
  id: 101,
  number: 1,
  repository_url: "https://api.github.com/repos/org/repo",
  url: "https://api.github.com/repos/org/repo/issues/1",
};

test("githubOwnerId spells github:<repositoryId>:<id>:<number> — the same wire format @matchwire/harness pins in github-issue-identity.test.ts", () => {
  expect(githubOwnerId(ref)).toBe("github:11:101:1");
});

test("parseGitHubOwnerId round-trips the format and refuses zero, a leading zero, another key and trailing bytes", () => {
  expect(parseGitHubOwnerId("github:11:101:1")).toEqual(ref);
  expect(parseGitHubOwnerId(githubOwnerId(ref))).toEqual(ref);
  for (const bad of [
    "github:0:1:1",
    "github:01:1:1",
    "issue-1",
    "github:11:101:1\n",
    "github:11:101:1x",
  ])
    expect(parseGitHubOwnerId(bad)).toBeNull();
});

test("matchesGitHubIssue is true for the native issue the key names and false on each field alone", () => {
  const scoped = { ...ref, repository: "org/repo" };
  expect(matchesGitHubIssue(issue, scoped)).toBe(true);
  expect(matchesGitHubIssue({ ...issue, pull_request: {} }, scoped)).toBe(false);
  expect(matchesGitHubIssue({ ...issue, id: 102 }, scoped)).toBe(false);
  expect(matchesGitHubIssue({ ...issue, number: 2 }, scoped)).toBe(false);
  expect(
    matchesGitHubIssue(
      { ...issue, repository_url: "https://api.github.com/repos/org/other" },
      scoped,
    ),
  ).toBe(false);
  expect(
    matchesGitHubIssue({ ...issue, url: "https://api.github.com/repos/org/repo/issues/2" }, scoped),
  ).toBe(false);
});
