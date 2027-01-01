import type { GitHubConfig, NativeIssue } from "./quality-github-scope";
export const config: GitHubConfig = {
  repository: "test/repo",
  repositoryId: 11,
  releaseId: 22,
  selection: { kind: "label", id: 33, name: "quality-bug" },
};
/** The categories of GitHub's issue statuses. */
export const status = {
  backlog: { category: "backlog" },
  todo: { category: "planned" },
  started: { category: "started" },
};
const base = "https://api.github.com/repos/test/repo";
export function nativeIssue(id = 101, number = 1): NativeIssue {
  return {
    id,
    node_id: `I_${id}`,
    number,
    url: `${base}/issues/${number}`,
    repository_url: base,
    title: "existing",
    body: "",
    state: "open",
    state_reason: null,
    status: status.backlog,
    labels: [{ id: 33, name: "quality-bug" }],
    assignees: [],
    milestone: null,
  };
}
