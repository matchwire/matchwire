// Pure native GitHub issue identity of the quality writer: the owner key's
// wire format `github:<repositoryId>:<id>:<number>` and the predicate that a
// native issue is the one the key names. `@matchwire/harness` keeps its own
// copy (`github-issue-identity.ts`) for the local activity instruments, and
// the two are not shared through an import: a product workspace package never
// depends on the harness (ADR-0250), so each side pins the wire format by
// spelling in its own suite (`quality-github-identity.test.ts` here,
// `github-issue-identity.test.ts` there), and a change on one side goes red on
// that side until the other follows.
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
