// Pure native identity of the local activity instruments (`github-unit.ts`
// imports it as a sibling; a consumer as `@matchwire/harness/github-issue-identity`).
// The quality writer in `packages/evals` keeps its own copy
// (`quality-github-identity.ts`) rather than importing this one: a product
// workspace package never depends on the harness (ADR-0250), so the two sides
// pin the same wire format by spelling in their own suites
// (`github-issue-identity.test.ts` here, `quality-github-identity.test.ts` there).
export type GitHubIssueIdentity = { repositoryId: number; id: number; number: number };

export const githubOwnerId = (ref: GitHubIssueIdentity) =>
  `github:${ref.repositoryId}:${ref.id}:${ref.number}`;

// Syntax only: the writer retains its schema validation and its existing errors.
export function parseGitHubOwnerId(value: string): GitHubIssueIdentity | null {
  const match = /^github:([1-9][0-9]*):([1-9][0-9]*):([1-9][0-9]*)$/.exec(value);
  return match
    ? { repositoryId: Number(match[1]), id: Number(match[2]), number: Number(match[3]) }
    : null;
}

export function isSafeGitHubIdentity(ref: GitHubIssueIdentity): boolean {
  return [ref.repositoryId, ref.id, ref.number].every((id) => Number.isSafeInteger(id) && id > 0);
}

export function matchesGitHubIssue(
  issue: {
    id: unknown;
    number: unknown;
    repository_url: unknown;
    url: unknown;
    pull_request?: unknown;
  },
  ref: GitHubIssueIdentity & { repository: string },
): boolean {
  return (
    issue.pull_request === undefined &&
    issue.id === ref.id &&
    issue.number === ref.number &&
    issue.repository_url === `https://api.github.com/repos/${ref.repository}` &&
    issue.url === `https://api.github.com/repos/${ref.repository}/issues/${ref.number}`
  );
}
