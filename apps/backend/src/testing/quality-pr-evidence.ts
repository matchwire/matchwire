import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { URL_MAX_LENGTH } from "@matchwire/schema";
import { hash, sourceSchema } from "@matchwire/evals/quality-artifacts";
import {
  boundedBytes,
  loadJson,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import type { Finding } from "@matchwire/evals/quality-writer";

/** Includes markers and JSON-escaped diagnostic fields; a note-sized ceiling loses valid reports. */
export const PR_BODY_MAX_LENGTH = 64 * 1024;
const PR_NUMBER_PATTERN = /^[1-9][0-9]*$/;
/** GitHub's list endpoints: rows asked per page, and the page walk's ceiling. */
const GITHUB_LIST_PAGE_SIZE = 100;
const GITHUB_LIST_MAX_PAGES = 100;
const prBodySchema = z.string().max(PR_BODY_MAX_LENGTH);
export const prProgressSchema = z.strictObject({
  version: z.literal(1),
  operation: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  repository: sourceSchema.shape.repo,
  owner: z.string().url().max(URL_MAX_LENGTH),
  occurrence: z.uuid(),
  originalDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  body: prBodySchema,
  sent: z.enum(["unexecuted", "unknown", "acknowledged"]),
  id: z.number().int().positive().nullable(),
});

function isOutsidePrScope(owner: string, repo: string) {
  return (
    !owner.startsWith(`https://github.com/${repo}/pull/`) ||
    !PR_NUMBER_PATTERN.test(owner.slice(`https://github.com/${repo}/pull/`.length))
  );
}

export function prOperation(repo: string, owner: string, occurrence: string, digest: string) {
  if (isOutsidePrScope(owner, repo)) throw new Error("pr-scope-mismatch");
  return hash(boundedBytes({ repo, owner, occurrence, digest }));
}

export function findPrOwners(
  repo: string,
  occurrence: string,
  identity: string | undefined,
  get: (endpoint: string) => unknown,
) {
  sourceSchema.shape.repo.parse(repo);
  const owners: string[] = [],
    seen = new Set<number>();
  for (let page = 1; page <= GITHUB_LIST_MAX_PAGES; page++) {
    const rows = z
      .array(
        z.object({
          number: z.number().int().positive(),
          body: prBodySchema.nullable(),
          html_url: z.string().url().max(URL_MAX_LENGTH),
        }),
      )
      .max(GITHUB_LIST_PAGE_SIZE)
      .parse(get(`repos/${repo}/pulls?state=open&per_page=${GITHUB_LIST_PAGE_SIZE}&page=${page}`));
    for (const row of rows) {
      if (seen.has(row.number)) throw new Error("pr-list-changed");
      seen.add(row.number);
      const bodies = [
        row.body ?? "",
        ...prComments(`repos/${repo}`, String(row.number), get).map((c) => c.body),
      ];
      if (
        bodies.some(
          (body) =>
            body.includes(`quality-occurrence:${occurrence}`) ||
            (identity && body.includes(`quality-cause:${identity}`)),
        )
      )
        owners.push(row.html_url);
    }
    if (rows.length < GITHUB_LIST_PAGE_SIZE) return owners;
  }
  throw new Error("pr-list-incomplete");
}

/** Existing PR ownership gets evidence, never a second work item or a durable-original receipt. */
export async function recordPrEvidence(
  repo: string,
  owner: string,
  finding: Finding,
  directory: string,
  get: (endpoint: string) => unknown,
  post: (endpoint: string, body: { body: string }) => unknown,
  checkpoint?: () => void,
) {
  sourceSchema.shape.repo.parse(repo);
  const url = new URL(prProgressSchema.shape.owner.parse(owner));
  const prefix = `/${repo}/pull/`;
  const prNumber = url.pathname.slice(prefix.length);
  const isPrScopeMismatch =
    url.origin !== "https://github.com" ||
    !url.pathname.startsWith(prefix) ||
    !PR_NUMBER_PATTERN.test(prNumber) ||
    url.search ||
    url.hash ||
    finding.repository !== repo;
  if (isPrScopeMismatch) throw new Error("pr-scope-mismatch");
  const base = `repos/${repo}`;
  const readOwner = () =>
    z
      .object({ number: z.number(), state: z.literal("open"), html_url: z.literal(owner) })
      .parse(get(`${base}/pulls/${prNumber}`));
  if (readOwner().number !== Number(prNumber)) throw new Error("pr-owner-mismatch");
  const operation = prOperation(repo, owner, finding.occurrence, finding.originalDigest);
  const marker = `quality-pr-report:${operation}`;
  const body = [
    marker,
    `quality-occurrence:${finding.occurrence}`,
    `quality-cause:${finding.cause.identity}`,
    `Confirmed additional evidence for this PR. Original digest: ${finding.originalDigest}.`,
    `Discovery: ${finding.sourceSha}; checked main: ${finding.mainSha}.`,
    "```json",
    JSON.stringify({
      expected: finding.expected,
      actual: finding.actual,
      cause: finding.cause,
      frequency: finding.frequency,
    }),
    "```",
    "The full original remains in the quality evidence store. This summary does not acknowledge its durable retention; retain the reproduction as a regression case or on the owning issue.",
  ].join("\n");
  prBodySchema.parse(body);
  const schema = prProgressSchema.extend({
    repository: z.literal(repo),
    occurrence: z.literal(finding.occurrence),
    originalDigest: z.literal(finding.originalDigest),
    operation: z.literal(operation),
    owner: z.literal(owner),
    body: z.literal(body),
    sent: z.enum(["unexecuted", "unknown", "acknowledged"]),
    id: z.number().int().positive().nullable(),
  });
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `pr-${operation.slice(7)}.json`);
  let progress: z.infer<typeof schema> = {
    version: 1,
    repository: repo,
    occurrence: finding.occurrence,
    originalDigest: finding.originalDigest,
    operation,
    owner,
    body,
    sent: "unexecuted",
    id: null,
  };
  try {
    progress = schema.parse(loadJson(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const persist = () => {
    reserveStore(directory, path, boundedBytes(progress).length, STORE_BYTES);
    saveJson(path, progress);
    checkpoint?.();
  };
  const comments = () => prComments(base, prNumber, get);
  const matches = comments().filter((c) => c.body.includes(marker));
  const isPrReportAmbiguous = matches.length > 1 || matches.some((c) => c.body !== body);
  if (isPrReportAmbiguous) throw new Error("pr-report-ambiguous");
  if (matches[0]) {
    progress.id = matches[0].id;
    progress.sent = "acknowledged";
  } else {
    if (progress.sent !== "unexecuted") throw new Error("pr-report-response-unknown");
    progress.sent = "unknown";
    persist();
    const result = z
      .object({ id: z.number().int().positive() })
      .parse(post(`${base}/issues/${prNumber}/comments`, { body }));
    progress.id = result.id;
    progress.sent = "acknowledged";
  }
  persist();
  readOwner();
  if (!comments().some((c) => c.id === progress.id && c.body === body))
    throw new Error("pr-report-readback-missing");
}

function prComments(base: string, number: string, get: (endpoint: string) => unknown) {
  const all: { id: number; body: string }[] = [],
    ids = new Set<number>();
  for (let page = 1; page <= GITHUB_LIST_MAX_PAGES; page++) {
    const rows = z
      .array(z.object({ id: z.number().int().positive(), body: prBodySchema }))
      .max(GITHUB_LIST_PAGE_SIZE)
      .parse(
        get(`${base}/issues/${number}/comments?per_page=${GITHUB_LIST_PAGE_SIZE}&page=${page}`),
      );
    for (const row of rows) {
      if (ids.has(row.id)) throw new Error("pr-comments-changed");
      ids.add(row.id);
      all.push(row);
    }
    if (rows.length < GITHUB_LIST_PAGE_SIZE) return all;
  }
  throw new Error("pr-comments-incomplete");
}
