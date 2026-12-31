import { STRING_SHORT_MAX_LENGTH } from "@matchwire/schema";
import { z } from "zod";
import { parseGitHubOwnerId } from "./quality-github-identity";
import {
  lifecycle,
  lifecycleBinding,
  readScopeReadiness,
  repoPath,
  scopeFromUrl,
  validateIssue,
  type GitHubReadScope,
} from "./quality-github-scope";
import { get, nativeId, pages, type GitHubTransport } from "./quality-github-transport";
import {
  qualitySweepAllowance,
  startSchema,
  type QualitySweepAllowance,
  type QualitySweepStart,
} from "./quality-sweep-budget";

const START_TITLE = "Quality sweep start";
/** Two days cover the current local day in every time zone. */
const RECENT_MS = 48 * 60 * 60 * 1000;

const commentSchema = z.object({
  id: nativeId,
  body: z.string(),
  issue_url: z.string(),
  user: z.object({ id: nativeId }).nullable(),
});

const closerSchema = z.object({
  closed_by: z.object({
    id: nativeId,
    login: z
      .string()
      .max(STRING_SHORT_MAX_LENGTH)
      .regex(/^[A-Za-z0-9-]+$/),
  }),
});
const pullSchema = z.object({
  id: nativeId,
  state: z.literal("open"),
  head: z.object({
    ref: z.string().max(STRING_SHORT_MAX_LENGTH),
    repo: z.object({ id: nativeId }).nullable(),
  }),
});

const publicStart = (start: QualitySweepStart) => ({
  ...startSchema.parse(start),
  scopes: [...new Set(start.scopes)].sort(),
});

/** The public start record. Post exactly this on the issue: admission reads it back. */
export function qualitySweepStartComment(start: QualitySweepStart): string {
  return `${START_TITLE}\n\n\`\`\`json\n${JSON.stringify(publicStart(start), null, 2)}\n\`\`\``;
}

function parseStartComment(body: string): QualitySweepStart {
  const json = /^Quality sweep start\s+```json\s+([\s\S]+?)\s+```\s*$/.exec(body)?.[1];
  if (!json) throw new Error("start comment unreadable");
  return publicStart(startSchema.parse(JSON.parse(json)));
}

/**
 * Whether a person decided against the work: someone who can write to the repository closed the
 * issue as not planned or duplicate, and no pull request of the unit is still open.
 */
async function declined(
  transport: GitHubTransport,
  scope: GitHubReadScope,
  number: number,
  native: unknown,
) {
  const path = repoPath(scope),
    closer = closerSchema.parse(native).closed_by;
  const access = z
    .object({
      permission: z.string().max(STRING_SHORT_MAX_LENGTH),
      user: z.object({ id: nativeId }),
    })
    .parse(await get(transport, `${path}/collaborators/${closer.login}/permission`));
  if (access.user.id !== closer.id || !["admin", "write"].includes(access.permission)) return false;
  // The branch family that the reservation and the activity reading use.
  const branch = new RegExp(`^feature/gh-${scope.repositoryId}-${number}(?:$|-)`, "i");
  const open = await pages(transport, `${path}/pulls?state=open`, pullSchema, scope);
  return !open.some(({ head }) => head.repo?.id === scope.repositoryId && branch.test(head.ref));
}

export type QualitySweepAdmissionInput = {
  /** The issue to start or resume, as its canonical key. */
  unit: string;
  /** Every label or issue URL of this sweep, bugs and harness work alike. */
  scopes: [string, ...string[]];
  /** The starts retained locally, including those under earlier scopes. */
  starts: QualitySweepStart[];
  /** The numeric account ID that posts the sweep's start comments. */
  writerId: number;
  now: number;
  timeZone: string;
  remaining: number;
};

/**
 * Admit one start from what GitHub shows. The caller cannot declare its earlier work
 * finished or its history complete: both are read here, and a failed read holds the start.
 */
export async function readQualitySweepAllowance(
  transport: GitHubTransport,
  input: QualitySweepAdmissionInput,
): Promise<QualitySweepAllowance> {
  const pending = (reason: string): QualitySweepAllowance => ({ status: "pending", reason });
  const { unit, now, timeZone, remaining } = input;
  try {
    const target = parseGitHubOwnerId(unit);
    const writerId = nativeId.parse(input.writerId);
    const starts = z.array(startSchema).parse(input.starts).map(publicStart);
    const urls = z
      .array(z.string())
      .nonempty()
      .parse([...new Set([...input.scopes, ...starts.flatMap((start) => start.scopes)])]);
    const scopes = [];
    for (const url of urls) scopes.push(await scopeFromUrl(transport, url));
    const [scope] = scopes;
    if (
      !target ||
      !scope ||
      scopes.some(
        (other) =>
          other.repositoryId !== target.repositoryId || other.repository !== scope.repository,
      )
    )
      return pending("one repository required");

    // Work under way in any scope, whether or not this machine remembers starting it.
    let targetSeen = false;
    for (const each of scopes)
      for (const row of (await readScopeReadiness(transport, each)).candidates) {
        if (row.key === unit) targetSeen = true;
        else if (row.nativeState !== "open") continue;
        else if (row.reason === "lifecycle-unknown") return pending("issue state unreadable");
        else if (row.state === "in-progress" || row.state === "verification-pending")
          return pending("owned work unresolved");
      }
    if (!targetSeen) return pending("unit outside the scopes");

    // Every unit started before must be verified or declined, even one that left its scope.
    const binding = await lifecycleBinding(transport, scope);
    for (const started of new Set(starts.map((start) => start.unit))) {
      if (started === unit) continue;
      const ref = parseGitHubOwnerId(started);
      if (!ref || ref.repositoryId !== scope.repositoryId) return pending("start unit unreadable");
      const native = await get(transport, `${repoPath(scope)}/issues/${ref.number}`);
      const issue = validateIssue(native, { repository: scope.repository, ...ref });
      const reason = issue.state === "closed" ? issue.state_reason : null;
      const finished =
        reason === "completed"
          ? lifecycle(issue, binding)?.state === "verified"
          : (reason === "not_planned" || reason === "duplicate") &&
            (await declined(transport, scope, ref.number, native));
      if (!finished) return pending("owned work unresolved");
    }

    // The retained history and the start comments must tell the same story.
    const since = now - RECENT_MS;
    const comments = await pages(
      transport,
      `${repoPath(scope)}/issues/comments?since=${encodeURIComponent(new Date(since).toISOString())}`,
      commentSchema,
      scope,
    );
    const posted = new Set<string>();
    for (const comment of comments) {
      if (comment.user?.id !== writerId || !comment.body.startsWith(START_TITLE)) continue;
      const start = parseStartComment(comment.body);
      const ref = parseGitHubOwnerId(start.unit);
      if (
        !ref ||
        !comment.issue_url.endsWith(`${repoPath(scope)}/issues/${ref.number}`) ||
        !starts.some((own) => JSON.stringify(own) === JSON.stringify(start))
      )
        return pending("start history disagrees");
      posted.add(start.startId);
    }
    if (starts.some((start) => Date.parse(start.startedAt) >= since && !posted.has(start.startId)))
      return pending("start history disagrees");

    return qualitySweepAllowance({
      starts,
      historyComplete: true,
      now,
      timeZone,
      remaining,
      unresolvedOwnedWork: false,
    });
  } catch {
    return pending("GitHub state unreadable");
  }
}
