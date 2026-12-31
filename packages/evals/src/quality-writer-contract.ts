import { z } from "zod";
import { STRING_SHORT_MAX_LENGTH } from "@matchwire/schema";
import { sourceSchema } from "./quality-artifacts";
export class WriterFault extends Error {}
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const text = z.string().min(1).max(2048);
const short = z.string().min(1).max(STRING_SHORT_MAX_LENGTH);
/** A complete finding report embeds three 2048-character fields plus JSON escapes and stable references. */
const QUALITY_REPORT_MAX_LENGTH = 64 * 1024;
export const reportText = z.string().max(QUALITY_REPORT_MAX_LENGTH);
const sha = sourceSchema.shape.sha;
export const findingSchema = z
  .strictObject({
    version: z.literal(1),
    occurrence: z.uuid(),
    repository: sourceSchema.shape.repo,
    originalDigest: digest,
    sourceSha: sha,
    mainSha: sha,
    expected: text,
    actual: text,
    cause: z.strictObject({
      identity: digest,
      contract: short,
      path: z
        .string()
        .max(512)
        .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+$/),
      rationale: text,
    }),
    frequency: z.strictObject({
      violations: z.number().int().positive(),
      attempts: z.number().int().positive(),
    }),
  })
  .refine((v) => v.frequency.violations <= v.frequency.attempts);
export type Finding = z.infer<typeof findingSchema>;
export const privateFindingSchema = z.strictObject({
  kind: z.literal("private"),
  source: z.enum(["sentry", "operational"]),
  reference: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
});
export type PrivateFinding = z.infer<typeof privateFindingSchema>;

export type WriteStep = "unexecuted" | "unknown" | "acknowledged";
export type WriterProgress<S, O> = {
  version: 1;
  backend: string;
  operation: string;
  finding: Finding;
  scope: S;
  owner: string | null;
  observed: O | null;
  create: WriteStep;
  comment: WriteStep;
  commentId: string | null;
  prepare: WriteStep;
  preparedReference: string | null;
  publish: WriteStep;
  originalReference: string | null;
  originalDigest: string;
  bytes: number;
  final: boolean;
  pending: string | null;
};
export type WriterCompletion = {
  state: "complete";
  owner: string;
  digest: string;
  operation: string;
};
export type TrackerResult<C extends WriterCompletion> =
  | C
  | { state: "routed"; route: "private"; reference: string }
  | { state: "pending"; reason: string; operation?: string };
/** Trusted binding: native calls validate complete responses; no adapter retries mutations.
 * Its codec preserves native facts and qualifies operation identities by backend and scope.
 */
export interface WriterPort<
  S extends { repository: string },
  O,
  I extends { description?: string | null },
  C extends WriterCompletion,
> {
  backend: string;
  repository: string;
  decode(value: unknown): WriterProgress<S, O>;
  encode(value: WriterProgress<S, O>): unknown;
  operationFor(scope: S, finding: Pick<Finding, "occurrence" | "originalDigest">): string;
  scope(intent?: { saved: S } | { fresh: true }): Promise<S>;
  issues(scope: S): Promise<I[]>;
  read(id: string, scope: S): Promise<I>;
  id(issue: I): string;
  snapshot(issue: I): O;
  originals(issue: I): { id: string; title: string }[];
  createdMatches(issue: I, title: string, report: string, scope: S): boolean;
  create(scope: S, title: string, description: string): Promise<string>;
  comments(owner: string): Promise<{ id: string; body: string }[]>;
  comment(owner: string, body: string): Promise<string>;
  sameReport(stored: string | null | undefined, intended: string): boolean;
  prepareOriginal(
    owner: string,
    occurrence: string,
    original: Buffer,
    title: string,
  ): Promise<{ reference: string; transfer(): Promise<void> }>;
  publishOriginal(owner: string, reference: string, title: string): Promise<string>;
  verifyOriginal(
    reference: string,
    title: string,
    bytes: number,
    digest: string,
    owner: string,
  ): Promise<void>;
  verifyRelations(issue: I, owner: string, observed: O): Promise<void>;
  originalReport(reference: string | null): string;
  complete(owner: string, reference: string, digest: string, operation: string, scope: S): C;
  reason(error: unknown): string | undefined;
}
