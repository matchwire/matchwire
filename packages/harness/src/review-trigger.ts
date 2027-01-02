// Native event and execution identities shared by preparation and admission.
// The event side (trigger, publication) requires exactly one native PR
// association. A reader that already names its PR may also accept the EMPTY
// association a merge leaves behind, but only through a complete unique
// commit-to-PR association naming that same PR — the instrument the history
// search already uses to exclude an unassociated routing (ADR-0004). The
// routing side of that match is the caller's job: it passes the number only for a
// run whose routing names that PR, and asserts the head afterwards.
import assert from "node:assert/strict";
import type { Api } from "./review-receipt.ts";

export const DCO_PATH = ".github/workflows/dco.yml";
export type Upstream = { run: number; attempt: number };
type Row = Record<string, unknown>;
export function row(value: unknown): Row {
  assert(value && typeof value === "object" && !Array.isArray(value), "native object missing");
  return value as Row;
}
export function stringValue(value: unknown): string {
  assert(typeof value === "string" && value.length > 0);
  return value;
}
export function integerValue(value: unknown): number {
  assert(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}
export function routing(title: unknown) {
  assert(typeof title === "string", "missing review routing");
  const match =
    /^Claude Review \/ PR (0|[1-9][0-9]*) \/ ([a-f0-9]{40}) \/ DCO ([1-9][0-9]*):([1-9][0-9]*)$/.exec(
      title,
    );
  assert(match, "invalid review routing");
  const result = {
    pr: Number(match[1]),
    head: match[2],
    run: Number(match[3]),
    attempt: Number(match[4]),
  };
  assert(
    Number.isSafeInteger(result.pr) &&
      Number.isSafeInteger(result.run) &&
      Number.isSafeInteger(result.attempt),
  );
  return result;
}
export function route(title: unknown): Upstream {
  const { run, attempt } = routing(title);
  return { run, attempt };
}
// How much of a DCO run a reader requires of the attempt it names:
// - `true`: the attempt is the run's newest, and the run and the attempt both
//   succeeded. The trigger of a running review and the newest review that an
//   admission reads are judged this way, at every read.
// - `"earlier"`: the attempt's own record succeeded on this repository's own
//   head. Later attempts of the same run are no reason to refuse it: starting
//   a DCO run again changes neither the head nor the diff that the earlier
//   review judged (ADR-0004). Only the receipt of an earlier review is read
//   this way, never the trigger of a write.
// - `false`: identity alone, for a routing that the history lists.
export type Standing = boolean | "earlier";
export function upstream(
  api: Api,
  repository: { id: number; name: string },
  ref: Upstream,
  current: Standing = true,
  requireAssociation = true,
  pr?: number,
) {
  if (pr !== undefined) integerValue(pr);
  const base = `repos/${repository.name}`;
  const workflow = row(api(`${base}/actions/workflows/dco.yml`));
  integerValue(workflow.id);
  integerValue(ref.run);
  integerValue(ref.attempt);
  assert(workflow.path === DCO_PATH && workflow.state === "active", "wrong DCO workflow");
  const latest = row(api(`${base}/actions/runs/${ref.run}`));
  const run = row(api(`${base}/actions/runs/${ref.run}/attempts/${ref.attempt}`));
  const newest = current === true;
  const judged = current !== false;
  if (newest) assert(latest.run_attempt === ref.attempt, "DCO attempt superseded");
  if (current === "earlier") {
    // The run's newest record is still the same run on the same head, and its
    // attempt is this one or a later one.
    integerValue(latest.run_attempt);
    assert(
      latest.id === ref.run &&
        (latest.run_attempt as number) >= ref.attempt &&
        latest.workflow_id === workflow.id &&
        latest.path === DCO_PATH &&
        latest.event === "pull_request" &&
        row(latest.repository).id === repository.id &&
        latest.head_sha === run.head_sha,
      "wrong DCO execution",
    );
  }
  for (const value of newest ? [latest, run] : [run]) {
    assert(
      value.id === ref.run &&
        value.run_attempt === ref.attempt &&
        value.workflow_id === workflow.id &&
        value.path === DCO_PATH &&
        value.event === "pull_request" &&
        row(value.repository).id === repository.id &&
        row(value.repository).full_name === repository.name &&
        (!judged ||
          (row(value.head_repository).id === repository.id &&
            row(value.head_repository).full_name === repository.name)),
      "wrong DCO execution",
    );
    if (judged)
      assert(value.status === "completed" && value.conclusion === "success", "DCO not successful");
  }
  if (newest)
    assert.deepEqual(
      [latest.head_sha, latest.pull_requests, latest.actor],
      [run.head_sha, run.pull_requests, run.actor],
      "DCO association moved",
    );
  if (!requireAssociation) return { run, pr: 0 };
  assert(/^[a-f0-9]{40}$/.test(stringValue(run.head_sha)), "invalid DCO head");
  assert(Array.isArray(run.pull_requests), "ambiguous DCO PR association");
  if (pr !== undefined && run.pull_requests.length === 0) {
    // GitHub assembles `pull_requests` from the PRs open at read time, so a
    // merging or merged PR reads empty. Resolve the reader's own number through
    // the head commit instead; anything but that one PR, alone and complete,
    // keeps the event-side refusal.
    const linked = api(`${base}/commits/${run.head_sha}/pulls?per_page=100&page=1`);
    assert(
      Array.isArray(linked) && linked.length === 1 && row(linked[0]).number === pr,
      "ambiguous DCO PR association",
    );
    return { run, pr };
  }
  assert(run.pull_requests.length === 1, "ambiguous DCO PR association");
  const associated = row(run.pull_requests[0]).number;
  integerValue(associated);
  assert(pr === undefined || associated === pr, "ambiguous DCO PR association");
  return { run, pr: associated as number };
}
// True when the DCO run that a review names has an attempt newer than the one
// it names. The review of the newer attempt answers for the same head.
export function superseded(api: Api, repository: { id: number; name: string }, ref: Upstream) {
  integerValue(ref.run);
  integerValue(ref.attempt);
  const latest = row(api(`repos/${repository.name}/actions/runs/${ref.run}`));
  integerValue(latest.run_attempt);
  assert(
    latest.id === ref.run &&
      latest.path === DCO_PATH &&
      latest.event === "pull_request" &&
      row(latest.repository).id === repository.id,
    "wrong DCO execution",
  );
  return (latest.run_attempt as number) > ref.attempt;
}
const canWrite = (api: Api, repo: string, login: string) =>
  ["admin", "maintain", "write"].includes(
    stringValue(
      row(api(`repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)).permission,
    ),
  );
// The title and body that the reviewer may read. Anyone can open a pull request
// between two branches of a public repository, so the author's own permission
// decides, and an author without write access gives null.
export function description(api: Api, repo: string, prNumber: number) {
  const pr = row(api(`repos/${repo}/pulls/${prNumber}`));
  const author = row(pr.user);
  if (author.type !== "User" || !canWrite(api, repo, stringValue(author.login))) return null;
  return { title: stringValue(pr.title), body: typeof pr.body === "string" ? pr.body : "" };
}
export function eligible(api: Api, repo: string, prNumber: number, head: string, actor: Row) {
  const pr = row(api(`repos/${repo}/pulls/${prNumber}`));
  assert(
    pr.number === prNumber &&
      pr.state === "open" &&
      pr.draft === false &&
      row(row(pr.head).repo).full_name === repo &&
      row(row(pr.base).repo).full_name === repo &&
      row(pr.head).sha === head,
    "PR is ineligible or changed",
  );
  assert(actor.type === "User" && typeof actor.login === "string", "review actor is not human");
  assert(canWrite(api, repo, actor.login), "actor cannot request review");
  if (row(pr.user).type === "Bot") {
    const commit = row(api(`repos/${repo}/commits/${head}`));
    assert(row(commit.author).type === "User", "bot PR has no mapped human takeover");
  }
  return pr;
}
