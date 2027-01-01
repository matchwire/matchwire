import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, realpathSync } from "node:fs";
import {
  githubOwnerId,
  isSafeGitHubIdentity,
  matchesGitHubIssue,
  parseGitHubOwnerId,
  type GitHubIssueIdentity,
} from "./github-issue-identity.ts";

export function githubUnit(key: string) {
  const ref = parseGitHubOwnerId(key);
  if (!ref || !isSafeGitHubIdentity(ref) || githubOwnerId(ref) !== key)
    throw new TypeError("invalid GitHub unit identity");
  return { ...ref, key, stem: `gh-${ref.repositoryId}-${ref.number}` };
}

export function githubIssueUrl(value: string, ref: GitHubIssueIdentity) {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/.exec(
      value,
    );
  if (!match?.[1] || match[0] !== value || Number(match[2]) !== ref.number)
    throw new TypeError("invalid GitHub Issue URL");
  return match[1];
}

/** Offline syntax only; native repository and merge evidence belong to the caller. */
export function githubPrUrl(value: string) {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/.exec(value);
  const number = Number(match?.[2]);
  if (!match?.[1] || match[0] !== value || !Number.isSafeInteger(number))
    throw new TypeError("invalid GitHub PR URL");
  return { repository: match[1], number };
}

type Read = (
  command: string,
  args: string[],
) => { ok: boolean; stdout?: string; reason?: string; status?: number | null };
export function bindGitHubUnit(key: string, issueUrl: string, read: Read, repoOverride?: string) {
  const ref = githubUnit(key),
    repository = githubIssueUrl(issueUrl, ref);
  const run = (command: string, args: string[]) => {
    const result = read(command, args);
    if (!result.ok || result.stdout === undefined)
      throw new Error(result.reason || "native read unavailable");
    return result.stdout;
  };
  const api = (path: string) => JSON.parse(run("gh", ["api", path]));
  if (repoOverride && repoOverride !== repository) throw new Error("REPO repository mismatch");
  const origin = run("git", ["remote", "get-url", "origin"]).trim();
  const originMatch =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)\/?$/.exec(
      origin,
    );
  if (!originMatch?.[1]) throw new Error("origin repository unreadable");
  const originRepository = originMatch[1].replace(/\.git$/, "");
  const repo = api(`repos/${repository}`),
    checkout = api(`repos/${originRepository}`);
  if (
    repo.id !== ref.repositoryId ||
    repo.full_name !== repository ||
    checkout.id !== repo.id ||
    checkout.full_name !== repo.full_name
  )
    throw new Error("native repository/origin mismatch");
  const issue = api(`repos/${repository}/issues/${ref.number}`);
  if (!matchesGitHubIssue(issue, { ...ref, repository }) || issue.html_url !== issueUrl)
    throw new Error("native Issue identity mismatch");
  return { ...ref, repository, issueUrl };
}

/** One JSON value per native page; stdout is streamed, never execFileSync-buffered. */
async function* pullPages(repository: string) {
  const child = spawn(
    "gh",
    ["api", `repos/${repository}/pulls?state=all&per_page=100`, "--paginate", "--jq", "tojson"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let reason = "";
  child.stderr.on("data", (chunk) => {
    reason = (reason + String(chunk)).slice(-4096);
  });
  child.on("error", (error) => {
    reason = error.message;
  });
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) yield JSON.parse(line) as unknown;
    if ((await closed) !== 0) throw new Error(reason || "native PR pages unavailable");
  } finally {
    lines.close();
    if (child.exitCode === null) child.kill();
    await closed;
  }
}

/** gh follows native Link pagination; a failing later page discards the whole reading. */
export async function githubPullRequests(unit: ReturnType<typeof bindGitHubUnit>) {
  const label = "native qualified head family";
  try {
    const pattern = new RegExp(`^feature/${unit.stem}(?:$|-)`, "i");
    const prs = [];
    let pages = 0;
    for await (const page of pullPages(unit.repository)) {
      if (!Array.isArray(page)) throw new Error("invalid native PR page");
      pages++;
      for (const pr of page) {
        if (
          !Number.isSafeInteger(pr.number) ||
          pr.number <= 0 ||
          typeof pr.head?.ref !== "string" ||
          !["open", "closed"].includes(pr.state) ||
          typeof pr.title !== "string" ||
          pr.base?.repo?.id !== unit.repositoryId ||
          pr.base.repo.full_name !== unit.repository ||
          pr.html_url !== `https://github.com/${unit.repository}/pull/${pr.number}`
        )
          throw new Error("invalid native PR identity");
        // An explicit null denotes a deleted repository, not this bound live base.
        if (pr.head.repo === null) continue;
        if (
          !Number.isSafeInteger(pr.head.repo?.id) ||
          pr.head.repo.id <= 0 ||
          typeof pr.head.repo.full_name !== "string" ||
          !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pr.head.repo.full_name)
        )
          throw new Error("invalid native PR head repository");
        if (
          pr.head.repo.id !== unit.repositoryId ||
          pr.head.repo.full_name !== unit.repository ||
          !pattern.test(pr.head.ref)
        )
          continue;
        prs.push({
          number: pr.number,
          url: pr.html_url,
          title: pr.title,
          headRefName: pr.head.ref,
          state: pr.merged_at ? "MERGED" : pr.state.toUpperCase(),
        });
      }
    }
    if (pages === 0) throw new Error("missing native PR pages");
    return { label, exact: false, ok: true as const, prs };
  } catch (error) {
    return { label, exact: false, ok: false as const, reason: String(error) };
  }
}

export type GitHubReservation = {
  key: string;
  issueUrl: string;
  owner: string;
  sha: string;
  parent: string;
};

const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ownerId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const reservationSubject = (key: string, owner: string) => `chore: reserve ${key} draft [${owner}]`;
export const githubClaimPattern = (key: string) =>
  new RegExp(`^chore: claim ${githubUnit(key).key} build\\b`);
const required = (read: Read, command: string, args: string[]) => {
  const result = read(command, args);
  if (!result.ok || result.stdout === undefined) throw new Error("reservation I/O unavailable");
  return result.stdout.trim();
};

/** Default transport inherits the caller's checkout; arguments never enter a shell. */
export const reservationIO: Read = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 60_000 });
  return { ok: result.status === 0, status: result.status, stdout: result.stdout ?? undefined };
};

function reservationBinding(key: string, issueUrl: string, read: Read) {
  const unit = bindGitHubUnit(key, issueUrl, read);
  const urls = [
    required(read, "git", ["remote", "get-url", "--all", "origin"]),
    required(read, "git", ["remote", "get-url", "--push", "--all", "origin"]),
  ] as const;
  for (const url of urls) {
    const match =
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)\/?$/.exec(
        url,
      );
    if (!match?.[1] || match[0] !== url) throw new Error("ambiguous reservation destination");
    const repository = match[1].replace(/\.git$/, "");
    const native = JSON.parse(required(read, "gh", ["api", `repos/${repository}`]));
    if (native.id !== unit.repositoryId || native.full_name !== unit.repository)
      throw new Error("reservation destination mismatch");
  }
  // Pass the remote name: an expanded URL would undergo a second insteadOf rewrite.
  return { ...unit, destination: "origin", ref: `refs/heads/feature/${unit.stem}` };
}

/** Prepare once, then retain the returned owner/SHA before any publication. */
export async function prepareGitHubReservation(
  key: string,
  issueUrl: string,
  read: Read = reservationIO,
  pulls = githubPullRequests,
): Promise<GitHubReservation> {
  const unit = reservationBinding(key, issueUrl, read);
  // Keeps `origin/main` current for the history reading. The parent never comes from it.
  required(read, "git", ["fetch", "--quiet", "--no-tags", "origin", "refs/heads/main"]);
  // Match the existing activity/PR family, including mixed-case branch names.
  const family = new RegExp(`^refs/heads/feature/${unit.stem}(?:$|-)`, "i");
  const local = required(read, "git", ["for-each-ref", "--format=%(refname)", "refs/heads"]);
  const remote = required(read, "git", ["ls-remote", "--heads", unit.destination]);
  const remoteHeads = remote
    ? remote.split("\n").map((row) => {
        const [sha, ref, extra] = row.split("\t");
        if (!sha || !objectId.test(sha) || !ref?.startsWith("refs/heads/") || extra !== undefined)
          throw new Error("unreadable reservation branch family");
        return { sha, ref };
      })
    : [];
  const remoteRefs = remoteHeads.map((head) => head.ref);
  const prs = await pulls(unit);
  if (!prs.ok) throw new Error("the unit's PR list could not be read, so no reservation was made");
  if ([...local.split("\n"), ...remoteRefs].some((ref) => family.test(ref)) || prs.prs.length)
    throw new Error("this unit already has a branch or a PR, so no reservation was made");
  refuseParallelQualityUnit(unit, read);
  // The parent is the commit that this call's own reading of origin names as `main`.
  // FETCH_HEAD is one file for each worktree, and any other fetch in the same worktree
  // rewrites it while the reads above wait for GitHub.
  const main = remoteHeads.find((head) => head.ref === "refs/heads/main")?.sha;
  if (!main) throw new Error("origin has no main branch, so no reservation was made");
  required(read, "git", ["fetch", "--quiet", "--no-tags", unit.destination, main]);
  return createReservation(key, issueUrl, main, read);
}

const QUALITY_LABELS = ["quality-bug", "quality-harness"];

/**
 * The quality sweep repairs one issue at a time, so a quality issue gets no reservation
 * while another one is unfinished on GitHub. An unreadable answer refuses as well.
 */
function refuseParallelQualityUnit(unit: ReturnType<typeof reservationBinding>, read: Read) {
  const api = (path: string, ...options: string[]) =>
    JSON.parse(required(read, "gh", ["api", path, ...options])) as unknown;
  const names = (issue: { labels?: unknown }) => {
    if (!Array.isArray(issue.labels)) throw new Error("unreadable issue labels");
    return issue.labels.map((label: { name?: unknown }) => {
      if (typeof label?.name !== "string") throw new Error("unreadable issue labels");
      return label.name;
    });
  };
  const isQuality = (issue: object) => names(issue).some((name) => QUALITY_LABELS.includes(name));
  const own = api(`repos/${unit.repository}/issues/${unit.number}`) as { id?: unknown };
  if (own.id !== unit.id) throw new Error("native Issue identity mismatch");
  if (!isQuality(own)) return;
  for (const label of QUALITY_LABELS) {
    const pages = api(
      `repos/${unit.repository}/issues?state=open&labels=${label}&per_page=100`,
      "--paginate",
      "--slurp",
    );
    if (!Array.isArray(pages) || !pages.length || !pages.every((page) => Array.isArray(page)))
      throw new Error("unreadable unfinished quality issues");
    for (const other of pages.flat() as Record<string, unknown>[]) {
      if (!Number.isSafeInteger(other?.id)) throw new Error("unreadable unfinished quality issues");
      if (other.id === unit.id || other.pull_request !== undefined) continue;
      // An issue older than statuses answers null. An answer without the field tells nothing.
      const status = other.status as { category?: unknown } | null | undefined;
      if (status !== null && typeof status?.category !== "string")
        throw new Error("unreadable issue status");
      if (status?.category === "started" || names(other).includes("verification-pending"))
        throw new Error(
          `quality issue ${String(other.number)} is still unfinished, so no reservation was made`,
        );
    }
  }
}

function createReservation(key: string, issueUrl: string, parent: string, read: Read) {
  if (!objectId.test(parent)) throw new Error("invalid reservation parent");
  const tree = required(read, "git", ["rev-parse", `${parent}^{tree}`]);
  const name = required(read, "git", ["config", "user.name"]);
  const email = required(read, "git", ["config", "user.email"]);
  if (!name || !email || /[\r\n<>]/.test(name + email))
    throw new Error("invalid reservation signoff");
  const owner = randomUUID();
  const message = `${reservationSubject(key, owner)}\n\nSigned-off-by: ${name} <${email}>`;
  const sha = required(read, "git", ["commit-tree", tree, "-p", parent, "-m", message]);
  if (!objectId.test(sha)) throw new Error("invalid reservation commit");
  return { key, issueUrl, owner, sha, parent };
}

/** Share the instrument's real collection; an assessment supplied by a caller is never authority. */
async function staleGitHubParent(
  key: string,
  issueUrl: string,
  staleMin: number,
  read: Read,
  pulls: typeof githubPullRequests,
) {
  reservationBinding(key, issueUrl, read);
  required(read, "git", [
    "fetch",
    "--quiet",
    "--no-tags",
    "origin",
    "+refs/heads/*:refs/remotes/origin/*",
  ]);
  const before = observeGitHubReservation(key, issueUrl, read);
  const { observeUnitActivity } = await import(
    new URL("./unit-activity.mjs", import.meta.url).href
  );
  const observed = await observeUnitActivity(
    [key, "--issue-url", issueUrl, "--stale-min", String(staleMin)],
    read,
    pulls,
  );
  if (observed.judgement?.verdict !== "stale" || !observed.reservation?.tip)
    throw new Error("a GitHub takeover needs a stale build observed on the canonical ref");
  const after = observeGitHubReservation(key, issueUrl, read);
  if (after.tip !== observed.reservation.tip || after.tip !== before.tip)
    throw new Error("takeover parent advanced");
  return after.tip as string;
}

/** Retain this attempt and its object before publication, preserving the canonical tree/history. */
export async function prepareGitHubTakeover(
  key: string,
  issueUrl: string,
  staleMin = 120,
  read: Read = reservationIO,
  pulls = githubPullRequests,
) {
  const parent = await staleGitHubParent(key, issueUrl, staleMin, read, pulls);
  const attempt = createReservation(key, issueUrl, parent, read);
  if (observeGitHubReservation(key, issueUrl, read).tip !== parent)
    throw new Error("takeover parent advanced during preparation");
  return attempt;
}

/** Retry this identity only: a different or missing tip never falls back to creating a new reservation. */
export async function publishGitHubTakeover(
  attempt: GitHubReservation,
  staleMin = 120,
  read: Read = reservationIO,
  pulls = githubPullRequests,
): Promise<ReservationReading> {
  try {
    const unit = validateReservation(attempt, read);
    const before = readGitHubReservation(attempt, read);
    if (before.status !== "conflict") return before;
    if (observeGitHubReservation(attempt.key, attempt.issueUrl, read).tip !== attempt.parent)
      return before;
    if (
      (await staleGitHubParent(attempt.key, attempt.issueUrl, staleMin, read, pulls)) !==
      attempt.parent
    )
      return { status: "conflict" };
    try {
      conditionalGitHubRefUpdate(read, unit.destination, unit.ref, attempt.sha, attempt.parent);
    } catch {
      // Resolve a lost acknowledgement with the exact retained identity below.
    }
    return readGitHubReservation(attempt, read);
  } catch {
    return { status: "unknown" };
  }
}

function validateReservation(attempt: GitHubReservation, read: Read) {
  if (!ownerId.test(attempt.owner) || !objectId.test(attempt.sha) || !objectId.test(attempt.parent))
    throw new Error("invalid retained reservation");
  const unit = reservationBinding(attempt.key, attempt.issueUrl, read);
  const shape = required(read, "git", ["show", "-s", "--format=%P%n%T%n%B", attempt.sha]);
  const [parent, tree, ...body] = shape.split("\n");
  const expectedTree = required(read, "git", ["rev-parse", `${attempt.parent}^{tree}`]);
  if (
    parent !== attempt.parent ||
    tree !== expectedTree ||
    body[0] !== reservationSubject(attempt.key, attempt.owner) ||
    !/^Signed-off-by: [^\n<>]+ <[^\n<>]+>$/m.test(body.join("\n"))
  )
    throw new Error("retained reservation commit mismatch");
  return unit;
}

export type ReservationReading = { status: "confirmed" | "absent" | "conflict" | "unknown" };

/** Read ownership by ancestry, never by the committer clock or a folded local ref. */
export function githubReservationHistory(key: string, issueUrl: string, tip: string, read: Read) {
  if (!objectId.test(tip)) throw new Error("invalid reservation tip");
  if (required(read, "git", ["rev-parse", "--is-shallow-repository"]) !== "false")
    throw new Error("reservation history incomplete");
  const markers = required(read, "git", [
    "log",
    "--topo-order",
    "--format=%H%x09%s",
    "--grep=^chore: reserve github:",
    `origin/main..${tip}`,
  ]);
  let latest: GitHubReservation | undefined;
  let previous: string | undefined;
  for (const row of markers ? markers.split("\n") : []) {
    const [sha, candidate] = row.split("\t");
    if (!candidate?.startsWith("chore: reserve github:")) continue;
    if (!sha) throw new Error("unreadable reservation marker");
    const [parent, subject] = required(read, "git", ["show", "-s", "--format=%P%n%s", sha]).split(
      "\n",
    );
    const owner = subject?.slice(`chore: reserve ${key} draft [`.length, -1) ?? "";
    const attempt = { key, issueUrl, owner, sha, parent: parent ?? "" };
    if (subject !== reservationSubject(key, owner))
      throw new Error("conflicting reservation identity");
    validateReservation(attempt, read);
    if (previous) required(read, "git", ["merge-base", "--is-ancestor", sha, previous]);
    else latest = attempt;
    previous = sha;
  }
  const claimed = latest
    ? required(read, "git", ["log", "--ancestry-path", "--format=%s", `${latest.sha}..${tip}`])
        .split("\n")
        .some((s) => githubClaimPattern(key).test(s))
    : false;
  return { reservation: latest, phase: claimed ? ("build" as const) : ("draft" as const) };
}

export function observeGitHubReservation(
  key: string,
  issueUrl: string,
  read: Read = reservationIO,
) {
  const unit = reservationBinding(key, issueUrl, read);
  const remote = required(read, "git", ["ls-remote", "--refs", unit.destination, unit.ref]);
  if (!remote) return { tip: null, reservation: undefined, phase: "draft" as const };
  const [tip, ref, extra] = remote.split("\t");
  if (!tip || !objectId.test(tip) || ref !== unit.ref || extra !== undefined)
    throw new Error("unreadable canonical reservation ref");
  required(read, "git", ["fetch", "--no-tags", unit.destination, tip]);
  return { tip, ...githubReservationHistory(key, issueUrl, tip, read) };
}

/** Explicit resume admits descendants; initial publication recovery deliberately does not. */
export function resumeGitHubReservation(attempt: GitHubReservation, read: Read = reservationIO) {
  const observed = observeGitHubReservation(attempt.key, attempt.issueUrl, read);
  validateReservation(attempt, read);
  if (
    !observed.tip ||
    observed.reservation?.sha !== attempt.sha ||
    observed.reservation.owner !== attempt.owner
  )
    throw new Error("reservation owner changed or missing");
  required(read, "git", ["merge-base", "--is-ancestor", attempt.sha, observed.tip]);
  return observed;
}

/** Attach only the requested reservation; retain index, worktree and unpublished descendants on resume. */
export function ownedGitHubWorktree(
  attempt: GitHubReservation,
  expected: string,
  path: string,
  branch: string,
  read: Read = reservationIO,
) {
  if (branch !== `feature/${githubUnit(attempt.key).stem}` || !objectId.test(expected))
    throw new Error("owned checkout identity mismatch");
  const revalidateRemote = () => {
    if (resumeGitHubReservation(attempt, read).tip !== expected)
      throw new Error("owned checkout remote advanced");
  };
  revalidateRemote();
  const reused = existsSync(path);
  const revalidateLocal = () => {
    const top = required(read, "git", ["-C", path, "rev-parse", "--show-toplevel"]);
    if (
      realpathSync(top) !== realpathSync(path) ||
      required(read, "git", ["-C", path, "symbolic-ref", "HEAD"]) !== `refs/heads/${branch}` ||
      realpathSync(
        required(read, "git", [
          "-C",
          path,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ]),
      ) !==
        realpathSync(
          required(read, "git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        )
    )
      throw new Error("owned checkout path or branch mismatch");
    const head = required(read, "git", ["-C", path, "rev-parse", "HEAD"]);
    if (!reused && head !== expected) throw new Error("owned checkout local tip advanced");
    required(read, "git", ["merge-base", "--is-ancestor", expected, head]);
    if (
      githubReservationHistory(attempt.key, attempt.issueUrl, head, read).reservation?.sha !==
      attempt.sha
    )
      throw new Error("owned checkout local owner changed");
  };
  if (!reused) {
    const local = required(read, "git", [
      "for-each-ref",
      "--format=%(objectname)",
      `refs/heads/${branch}`,
    ]);
    if (local && local !== expected) throw new Error("owned checkout local tip mismatch");
    required(
      read,
      "git",
      local ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, expected],
    );
  }
  revalidateLocal();
  return {
    reused,
    revalidate: () => {
      revalidateRemote();
      revalidateLocal();
    },
  };
}

/** Exact initial publication only: a descendant is not confirmation of the retained SHA. */
export function readGitHubReservation(
  attempt: GitHubReservation,
  read: Read = reservationIO,
): ReservationReading {
  try {
    const unit = validateReservation(attempt, read);
    const remote = required(read, "git", ["ls-remote", "--refs", unit.destination, unit.ref]);
    if (!remote) return { status: "absent" };
    const rows = remote.split("\n");
    const [sha, ref, extra] = (rows[0] ?? "").split("\t");
    if (rows.length !== 1 || ref !== unit.ref || extra !== undefined || !sha || !objectId.test(sha))
      return { status: "unknown" };
    if (sha !== attempt.sha) return { status: "conflict" };
    required(read, "git", ["fetch", "--no-tags", unit.destination, sha]);
    validateReservation(attempt, read);
    return { status: "confirmed" };
  } catch {
    return { status: "unknown" };
  }
}

/** @internal Transport only, not stale admission or a takeover entrypoint. */
export function conditionalGitHubRefUpdate(
  read: Read,
  destination: string,
  ref: string,
  sha: string,
  expected: string,
) {
  if (
    !/^refs\/heads\/feature\/gh-[1-9][0-9]*-[1-9][0-9]*$/.test(ref) ||
    !objectId.test(sha) ||
    (expected !== "" && !objectId.test(expected))
  )
    throw new Error("invalid conditional ref update");
  return read("git", [
    "push",
    "--porcelain",
    "--no-follow-tags",
    `--force-with-lease=${ref}:${expected}`,
    destination,
    `${sha}:${ref}`,
  ]);
}

/** Retry only this retained attempt, only after proven absence; never make another commit. */
export function publishGitHubReservation(
  attempt: GitHubReservation,
  read: Read = reservationIO,
): ReservationReading {
  const before = readGitHubReservation(attempt, read);
  if (before.status !== "absent") return before;
  try {
    const unit = validateReservation(attempt, read);
    conditionalGitHubRefUpdate(read, unit.destination, unit.ref, attempt.sha, "");
  } catch {
    // Lost acknowledgement is resolved by the exact same native readback.
  }
  return readGitHubReservation(attempt, read);
}
