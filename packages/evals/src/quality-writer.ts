import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { STRING_SHORT_MAX_LENGTH } from "@matchwire/schema";
import { hash } from "./quality-artifacts";
import {
  CapacityError,
  boundedBytes,
  loadJson,
  readBytes,
  reserveStore,
  saveBytes,
  saveJson,
  STORE_BYTES,
} from "./quality-storage";
import {
  WriterFault,
  type WriterPort,
  type WriterProgress,
  type WriterCompletion,
  type TrackerResult,
  findingSchema,
  privateFindingSchema,
  reportText,
  type Finding,
  type PrivateFinding,
} from "./quality-writer-contract";
export { findingSchema, WriterFault, type Finding } from "./quality-writer-contract";
const short = z.string().min(1).max(STRING_SHORT_MAX_LENGTH);
const marker = (kind: string, identity: string) => `quality-${kind}:${identity}`;
const identitySchema = z.object({
  occurrence: findingSchema.shape.occurrence,
  repository: findingSchema.shape.repository,
  sourceSha: findingSchema.shape.sourceSha,
  originalDigest: findingSchema.shape.originalDigest,
});
type WriterIdentity = z.infer<typeof identitySchema>;

function hasOwnerMarker(b: string, occurrence: string, cause: string | undefined) {
  return (
    b.includes(marker("occurrence", occurrence)) || (cause && b.includes(marker("cause", cause)))
  );
}

export class TrackerQualityWriter<
  S extends { repository: string },
  O,
  I extends { description?: string | null },
  C extends WriterCompletion,
> {
  private serial: Promise<unknown> = Promise.resolve();
  constructor(
    private native: WriterPort<S, O, I, C>,
    private directory: string,
    private checkpoint?: (progress: unknown) => void,
  ) {}
  /** One driver owns a scope. This queue intentionally makes no distributed-lock claim. */
  run(finding: Finding | PrivateFinding, original: Buffer): Promise<TrackerResult<C>> {
    if ("kind" in finding) {
      const routed = privateFindingSchema.safeParse(finding);
      return Promise.resolve(
        routed.success
          ? { state: "routed", route: "private", reference: routed.data.reference }
          : { state: "pending", reason: "invalid-private-reference" },
      );
    }
    const next = this.serial.then(() => this.write(finding, original));
    this.serial = next.catch(() => undefined);
    return next;
  }
  /** Admit exact original bytes first. Historical effects never authorize new mutations. */
  recover(identity: WriterIdentity, original: Buffer) {
    const next = this.serial.then(() => this.write(identity, original, true));
    this.serial = next.catch(() => undefined);
    return next;
  }
  /** Called by the product driver before diagnosis; final write repeats this search. */
  async inspect(
    occurrence: string,
    cause?: string,
  ): Promise<{ state: "ready"; owners: string[] } | { state: "pending"; reason: string }> {
    try {
      const scope = await this.native.scope(),
        issues = await this.native.issues(scope),
        owners: string[] = [];
      for (const issue of issues) {
        const bodies = [
          issue.description ?? "",
          ...(await this.native.comments(this.native.id(issue))).map((c) => c.body),
        ];
        if (bodies.some((b) => hasOwnerMarker(b, occurrence, cause)))
          owners.push(this.native.id(issue));
      }
      return owners.length > 1
        ? { state: "pending", reason: "ambiguous-owner" }
        : { state: "ready", owners };
    } catch (error) {
      // A tracker's own safe code says what kind of failure stopped the search; anything else
      // stays the bare word.
      const native = this.native.reason(error);
      return {
        state: "pending",
        reason: native ? `owner-search-unavailable:${native}` : "owner-search-unavailable",
      };
    }
  }
  private persist(p: WriterProgress<S, O>) {
    const safe = this.native.encode(p),
      file = join(this.directory, `writer-${p.operation.slice(7)}.json`);
    mkdirSync(this.directory, { recursive: true });
    reserveStore(this.directory, file, boundedBytes(safe).length, STORE_BYTES);
    saveJson(file, safe);
    this.checkpoint?.(safe);
  }
  private write(input: Finding, original: Buffer): Promise<TrackerResult<C>>;
  private write(
    input: WriterIdentity,
    original: Buffer,
    recoveryOnly: true,
  ): Promise<TrackerResult<C> | { state: "absent" }>;
  private async write(
    input: WriterIdentity | Finding,
    original: Buffer,
    recoveryOnly = false,
  ): Promise<TrackerResult<C> | { state: "absent" }> {
    let progress: WriterProgress<S, O> | undefined;
    try {
      const identity = identitySchema.parse(input);
      let finding = recoveryOnly ? undefined : findingSchema.parse(input);
      if (
        identity.repository !== this.native.repository ||
        hash(original) !== identity.originalDigest
      )
        throw new WriterFault("finding-origin-mismatch");
      boundedBytes(JSON.parse(original.toString()));
      mkdirSync(this.directory, { recursive: true });
      const saved = readdirSync(this.directory)
        .filter((name) => name.startsWith("writer-") && name.endsWith(".json"))
        .filter(
          (name) =>
            this.native.decode(loadJson(join(this.directory, name))).finding.occurrence ===
            identity.occurrence,
        );
      if (saved.length > 1) throw new WriterFault("ambiguous-progress");
      if (recoveryOnly && saved.length === 0) return { state: "absent" };
      const originalPath = join(
        this.directory,
        `${identity.occurrence}-${identity.originalDigest.slice(7, 23)}.json`,
      );
      try {
        if (hash(readBytes(originalPath)) !== identity.originalDigest)
          throw new WriterFault("original-conflict");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        reserveStore(this.directory, originalPath, original.length, STORE_BYTES);
        saveBytes(originalPath, original);
      }
      const retained = saved[0]
        ? this.native.decode(loadJson(join(this.directory, saved[0])))
        : undefined;
      const scope = await this.native.scope(retained ? { saved: retained.scope } : { fresh: true });
      if (scope.repository !== identity.repository)
        throw new WriterFault("scope-repository-mismatch");
      const operation = this.native.operationFor(scope, identity);
      try {
        const filename = saved[0] ?? `writer-${operation.slice(7)}.json`;
        progress = this.native.decode(loadJson(join(this.directory, filename)));
        const isProgressMismatch =
          filename !== `writer-${progress.operation.slice(7)}.json` ||
          progress.backend !== this.native.backend ||
          !isDeepStrictEqual(identitySchema.parse(progress.finding), identity) ||
          !isDeepStrictEqual(progress.scope, scope) ||
          progress.operation !== operation ||
          progress.originalDigest !== identity.originalDigest ||
          progress.bytes !== original.length;
        if (isProgressMismatch) throw new WriterFault("progress-mismatch");
        if (
          finding &&
          (finding.cause.identity !== progress.finding.cause.identity ||
            finding.cause.contract !== progress.finding.cause.contract ||
            finding.cause.path !== progress.finding.cause.path)
        )
          throw new WriterFault("progress-cause-mismatch");
        finding = progress.finding;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!finding) return { state: "absent" };
        progress = {
          version: 1,
          backend: this.native.backend,
          operation,
          finding,
          scope,
          owner: null,
          observed: null,
          create: "unexecuted",
          comment: "unexecuted",
          commentId: null,
          prepare: "unexecuted",
          preparedReference: null,
          publish: "unexecuted",
          originalReference: null,
          originalDigest: finding.originalDigest,
          bytes: original.length,
          final: false,
          pending: null,
        };
      }
      if (!finding) throw new WriterFault("finding-missing");
      this.persist(progress);
      if (recoveryOnly && progress.create === "unexecuted")
        throw new WriterFault("writer-continuation-required");
      const operationMarker = marker("operation", operation),
        commentMarker = marker("report", operation),
        originalTitle = marker("original", finding.originalDigest);
      const report = [
        operationMarker,
        marker("occurrence", finding.occurrence),
        marker("cause", finding.cause.identity),
        "",
        "Confirmed quality finding",
        "```json",
        JSON.stringify(
          {
            expected: finding.expected,
            actual: finding.actual,
            cause: finding.cause,
            sourceSha: finding.sourceSha,
            mainSha: finding.mainSha,
            frequency: finding.frequency,
            originalDigest: finding.originalDigest,
          },
          null,
          2,
        ),
        "```",
      ].join("\n");
      reportText.parse(report);
      const issues = await this.native.issues(scope),
        matches: I[] = [],
        recoveredOperations = new Set<string>();
      for (const issue of issues) {
        const bodies = [
          issue.description ?? "",
          ...(await this.native.comments(this.native.id(issue))).map((c) => c.body),
        ];
        if (bodies.some((b) => b.includes(operationMarker) || b.includes(commentMarker)))
          recoveredOperations.add(this.native.id(issue));
        if (
          bodies.some(
            (b) =>
              b.includes(operationMarker) ||
              b.includes(commentMarker) ||
              b.includes(marker("occurrence", finding.occurrence)) ||
              b.includes(marker("cause", finding.cause.identity)),
          )
        )
          matches.push(issue);
      }
      if (matches.length > 1) throw new WriterFault("ambiguous-owner");
      const isOwnerNotRediscovered =
        progress.owner && !matches.some((i) => this.native.id(i) === progress?.owner);
      if (isOwnerNotRediscovered) throw new WriterFault("owner-not-rediscovered");
      let issue = matches[0];
      // Without a saved baseline, the same operation on any searched surface cannot authorize
      // adopting foreign fields. A different operation's cause owner retains its current state.
      let verifyCreated =
        !progress.observed &&
        (progress.create !== "unexecuted" ||
          (!!issue && recoveredOperations.has(this.native.id(issue))));
      if (!issue) {
        // A missing marker after an unknown response is not evidence of failed creation.
        if (progress.create !== "unexecuted") throw new WriterFault("create-response-unknown");
        if (recoveryOnly) throw new WriterFault("writer-continuation-required");
        progress.create = "unknown";
        verifyCreated = true;
        this.persist(progress);
        progress.owner = await this.native.create(
          scope,
          `Quality: ${finding.cause.contract}`,
          report,
        );
        progress.create = "acknowledged";
        this.persist(progress);
        issue = await this.native.read(progress.owner, scope);
      } else if (!progress.owner) {
        progress.owner = this.native.id(issue);
        progress.create = "acknowledged";
      }
      if (
        verifyCreated &&
        !this.native.createdMatches(issue, `Quality: ${finding.cause.contract}`, report, scope)
      )
        throw new WriterFault("created-fields-mismatch");
      const owner = short.parse(progress.owner);
      if (!progress.observed) progress.observed = this.native.snapshot(issue);
      if (!isDeepStrictEqual(progress.observed, this.native.snapshot(issue)))
        throw new WriterFault("foreign-owner-change");
      this.persist(progress);
      const originals = this.native.originals(issue).filter((a) => a.title === originalTitle);
      if (originals.length > 1) throw new WriterFault("ambiguous-original");
      if (originals[0]) {
        if (progress.originalReference && progress.originalReference !== originals[0].id)
          throw new WriterFault("original-identity-changed");
        if (recoveryOnly && progress.publish === "unexecuted") {
          await this.native.verifyOriginal(
            originals[0].id,
            originalTitle,
            progress.bytes,
            progress.originalDigest,
            owner,
          );
          if (progress.prepare === "unknown") progress.prepare = "acknowledged";
          throw new WriterFault("writer-continuation-required");
        }
        progress.originalReference = originals[0].id;
        progress.publish = "acknowledged";
      }
      if (!progress.originalReference) {
        if (progress.publish !== "unexecuted") throw new WriterFault("original-response-unknown");
        if (recoveryOnly) throw new WriterFault("writer-continuation-required");
        if (progress.prepare === "unexecuted") {
          progress.prepare = "unknown";
          this.persist(progress);
          const prepared = await this.native.prepareOriginal(
            owner,
            finding.occurrence,
            original,
            originalTitle,
          );
          progress.preparedReference = prepared.reference;
          this.persist(progress);
          await prepared.transfer();
          progress.prepare = "acknowledged";
          this.persist(progress);
        }
        if (progress.prepare !== "acknowledged" || !progress.preparedReference)
          throw new WriterFault("prepare-response-unknown");
        progress.publish = "unknown";
        this.persist(progress);
        progress.originalReference = await this.native.publishOriginal(
          owner,
          progress.preparedReference,
          originalTitle,
        );
        progress.publish = "acknowledged";
        this.persist(progress);
      }
      await this.native.verifyOriginal(
        progress.originalReference,
        originalTitle,
        original.length,
        finding.originalDigest,
        owner,
      );
      const comments = (await this.native.comments(owner)).filter((c) =>
        c.body.includes(commentMarker),
      );
      if (comments.length > 1) throw new WriterFault("ambiguous-comment");
      const body = reportText.parse(
        `${commentMarker}\n${report}\n${this.native.originalReport(progress.originalReference)}`,
      );
      if (recoveryOnly && progress.comment === "unexecuted")
        throw new WriterFault("writer-continuation-required");
      if (comments[0]) {
        if (progress.commentId && progress.commentId !== comments[0].id)
          throw new WriterFault("comment-identity-changed");
        if (!this.native.sameReport(comments[0].body, body))
          throw new WriterFault("comment-fields-mismatch");
        progress.commentId = comments[0].id;
        progress.comment = "acknowledged";
      } else {
        if (progress.comment !== "unexecuted") throw new WriterFault("comment-response-unknown");
        if (recoveryOnly) throw new WriterFault("writer-continuation-required");
        progress.comment = "unknown";
        this.persist(progress);
        progress.commentId = await this.native.comment(owner, body);
        progress.comment = "acknowledged";
      }
      this.persist(progress);
      // Reports are writes too: last read is after the last comment, not before it.
      issue = await this.native.read(owner, scope);
      if (!isDeepStrictEqual(this.native.snapshot(issue), progress.observed))
        throw new WriterFault("foreign-owner-change");
      if (
        !this.native
          .originals(issue)
          .some((a) => a.id === progress?.originalReference && a.title === originalTitle)
      )
        throw new WriterFault("original-readback-missing");
      if (
        !(await this.native.comments(owner)).some(
          (c) => c.id === progress?.commentId && this.native.sameReport(c.body, body),
        )
      )
        throw new WriterFault("comment-readback-missing");
      await this.native.verifyRelations(issue, owner, progress.observed);
      progress.final = true;
      progress.pending = null;
      this.persist(progress);
      return this.native.complete(
        owner,
        short.parse(progress.originalReference),
        progress.originalDigest,
        operation,
        scope,
      );
    } catch (error) {
      const reason =
        this.native.reason(error) ??
        (error instanceof CapacityError
          ? "storage-capacity-exceeded"
          : error instanceof WriterFault
            ? error.message
            : "writer-unconfirmed");
      // Native errors can contain credentials or private payloads; persist only a safe code.
      if (progress) {
        progress.final = false;
        progress.pending = reason;
        try {
          this.persist(progress);
        } catch {
          /* previous checkpoint survives */
        }
      }
      return {
        state: "pending",
        reason,
        ...(progress ? { operation: progress.operation } : {}),
      };
    }
  }
}

export type { WriterPort } from "./quality-writer-contract";
