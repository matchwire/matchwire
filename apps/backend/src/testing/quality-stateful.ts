import fc from "fast-check";
import {
  campaignConfig,
  commandPathSchema,
  initialRecord,
  type CampaignRecord,
} from "./quality-stateful-record";
import {
  replayTrace,
  smokeTrace,
  traceSchema,
  type QualityDriver,
  type QualityStep,
  type QualityTrace,
  type Outcome,
} from "./quality-trace";
import { typescript } from "./quality-typescript";

export interface World {
  driver: QualityDriver;
  close(): Promise<void>;
}
export interface Model {
  saved: boolean;
  draftCreated: boolean;
}
export function enabled(model: Model, step: QualityStep) {
  switch (step.contract) {
    case "own-saves":
    case "hidden-save":
      return model.saved;
    case "draft-created":
      return !model.draftCreated;
    case "draft-owned":
      return model.draftCreated;
    default:
      return true;
  }
}
interface Real {
  execute(step: QualityStep): Promise<void>;
}
class Command implements fc.AsyncCommand<Model, Real> {
  constructor(readonly step: QualityStep) {}
  check(model: Readonly<Model>) {
    return enabled(model, this.step);
  }
  async run(model: Model, real: Real) {
    await real.execute(this.step);
    if (this.step.contract === "private-save") model.saved = true;
    if (this.step.contract === "draft-created") model.draftCreated = true;
  }
  toString() {
    return this.step.contract;
  }
}
function commandArbitrary(sha: string, maxCommands: number, replayPath?: string) {
  return fc.commands(
    smokeTrace(sha).steps.map((step) => fc.constant(new Command(step))),
    { maxCommands, size: "+2", replayPath },
  );
}
class Stop extends Error {
  constructor(
    readonly outcome: Outcome,
    readonly step?: QualityStep,
  ) {
    super(outcome);
  }
}
const identity = (step: QualityStep) => ({
  actor: step.actor,
  tool: step.tool,
  contract: step.contract,
});
const same = (a: CampaignRecord["finding"], b: CampaignRecord["finding"]) =>
  JSON.stringify(a) === JSON.stringify(b);
/** No world or operation runs in parallel; the supervisor owns hard termination. */
export async function runCampaign(
  input: unknown,
  options: {
    executionSha: string;
    createWorld(): Promise<World>;
    checkpoint?(record: CampaignRecord): void;
    signal?: AbortSignal;
    now?: () => number;
    replay?: unknown;
    elapsedBeforeMs?: number;
  },
) {
  const config = campaignConfig.parse(input),
    now = options.now ?? (() => performance.now());
  const started = now() - (options.elapsedBeforeMs ?? 0),
    record = initialRecord(config, options.executionSha, fc.__version);
  const save = () => {
    record.elapsedMs = now() - started;
    options.checkpoint?.(record);
  };
  const remaining = () => config.timeoutMs - (now() - started);
  const interrupted = () => options.signal?.aborted;
  const available = () => {
    if (interrupted()) {
      record.termination = "interrupted";
      return false;
    }
    if (remaining() <= 0 || record.counts.worlds >= config.maxWorlds) {
      record.termination = "budget_exhausted";
      return false;
    }
    return true;
  };
  const asTrace = (steps: QualityStep[]): QualityTrace => ({
    ...smokeTrace(record.sourceSha),
    steps,
  });
  async function executeCommands(commands: Iterable<fc.AsyncCommand<Model, Real>>) {
    if (!available())
      return { status: record.termination, sent: [] as QualityStep[], failed: undefined };
    record.counts.worlds++;
    save();
    const generated = [...commands],
      sent: QualityStep[] = [];
    record.counts.generatedSteps += generated.length;
    let skipped = 0;
    let world: World | undefined,
      status: Outcome = "passed",
      failed: QualityStep | undefined;
    try {
      world = await options.createWorld();
      const driver = world.driver;
      await fc.asyncModelRun(
        () => ({
          model: { saved: false, draftCreated: false },
          real: {
            async execute(step: QualityStep) {
              if (interrupted() || remaining() <= 0 || sent.length >= config.maxSteps)
                throw new Stop("budget_exhausted");
              // Only the actual send enters the trace. Refs live on this world's driver.
              const result = await replayTrace(
                asTrace([step]),
                {
                  ...driver,
                  async call(...args) {
                    sent.push(step);
                    record.counts.sentSteps++;
                    save();
                    return driver.call(...args);
                  },
                },
                {
                  executionSha: options.executionSha,
                  timeoutMs: remaining(),
                },
              );
              record.counts.completedChecks += result.completedChecks;
              if (result.status === "contract_violation" && !record.finding) {
                // Keep the observed violation even if this world's cleanup later stalls.
                record.finding = identity(step);
                record.originalTrace = asTrace(sent);
                record.trace = asTrace(sent);
                record.counts.originalSteps = sent.length;
                record.counts.reducedSteps = sent.length;
                record.shrink = "pending";
              }
              save();
              if (result.status !== "passed") throw new Stop(result.status, step);
            },
          },
        }),
        generated.map((command) => ({
          check(model: Readonly<Model>) {
            const accepted = command.check(model);
            if (!accepted) skipped++;
            return accepted;
          },
          run: (model: Model, real: Real) => command.run(model, real),
          toString: () => command.toString(),
        })),
      );
    } catch (error) {
      status = error instanceof Stop ? error.outcome : "environment_error";
      failed = error instanceof Stop ? error.step : undefined;
    } finally {
      record.counts.skippedSteps += skipped;
      record.counts.unvisitedSteps += generated.length - sent.length - skipped;
      if (world) {
        const closeStarted = now();
        record.cleanupStartedAtMs = Date.now();
        save();
        try {
          await world.close();
        } catch {
          status = "environment_error";
        }
        record.cleanupElapsedMs += now() - closeStarted;
        record.cleanupStartedAtMs = null;
        save();
      }
    }
    if (interrupted()) record.termination = "interrupted";
    return { status, sent, failed };
  }
  save();
  if (options.replay !== undefined) {
    const parsed = traceSchema.safeParse(options.replay);
    if (!parsed.success) {
      record.termination = "invalid_trace";
      save();
      return record;
    }
    record.sourceSha = parsed.data.sourceSha;
    // A direct trace is exact: refuse precondition skips instead of silently dropping them.
    const model: Model = { saved: false, draftCreated: false };
    for (const step of parsed.data.steps) {
      if (!enabled(model, step)) {
        record.termination = "invalid_trace";
        save();
        return record;
      }
      if (step.contract === "private-save") model.saved = true;
      if (step.contract === "draft-created") model.draftCreated = true;
    }
    const result = await executeCommands(parsed.data.steps.map((step) => new Command(step)));
    record.trace = result.sent.length ? asTrace(result.sent) : null;
    record.shrink = "not_needed";
    record.termination = interrupted() ? "interrupted" : result.status;
    if (result.status === "contract_violation" && result.failed)
      record.finding = identity(result.failed);
    if (result.status === "passed") record.counts.trials = 1;
    save();
    return record;
  }
  try {
    const details = await fc.check(
      fc.asyncProperty(
        commandArbitrary(record.sourceSha, config.maxSteps, config.commandPath),
        async (commands) => {
          if (!available() || record.counts.discards >= config.maxDiscards) {
            if (record.termination === "running") record.termination = "budget_exhausted";
            throw new fc.PreconditionFailure(true);
          }
          const shrinking = record.finding !== null;
          if (shrinking) record.counts.shrinkCandidates++;
          const result = await executeCommands(commands);
          if (
            interrupted() ||
            ["environment_error", "budget_exhausted", "interrupted"].includes(result.status)
          ) {
            record.termination = interrupted() ? "interrupted" : result.status;
            save();
            throw new fc.PreconditionFailure(true);
          }
          if (result.status === "invalid_trace") {
            if (!shrinking) record.termination = "invalid_trace";
            save();
            if (!shrinking) throw new fc.PreconditionFailure(true);
            return true;
          }
          if (result.status === "contract_violation" && result.failed) {
            const finding = identity(result.failed);
            if (!record.finding) {
              record.finding = finding;
              record.originalTrace = asTrace(result.sent);
              record.counts.originalSteps = result.sent.length;
              record.shrink = "pending";
            }
            if (same(record.finding, finding)) {
              if (!record.trace || result.sent.length <= record.trace.steps.length) {
                record.trace = asTrace(result.sent);
                record.counts.reducedSteps = result.sent.length;
              }
              save();
              return false;
            }
            save();
            return true;
          }
          if (!result.sent.length) {
            record.counts.discards++;
            save();
            throw new fc.PreconditionFailure();
          }
          if (!shrinking) record.counts.trials++;
          save();
          return true;
        },
      ),
      {
        seed: config.seed,
        path: config.path,
        numRuns: config.trials,
        maxSkipsPerRun: config.maxDiscards,
        markInterruptAsFailure: true,
      },
    );
    record.path = details.counterexamplePath ?? null;
    if (details.counterexample) {
      // fast-check documents replay metadata in the command rendering. Read its
      // JavaScript comment with the language scanner, then its JSON value. The
      // scanner's package is loaded here, on the counterexample path only.
      const ts = typescript();
      const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        false,
        ts.LanguageVariant.Standard,
        String(details.counterexample[0]),
      );
      while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
        if (scanner.getToken() !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
        const comment = scanner.getTokenText();
        if (comment.startsWith("/*replayPath="))
          record.commandPath = commandPathSchema.parse(JSON.parse(comment.slice(13, -2)));
      }
    }
    if (record.finding)
      record.shrink =
        details.interrupted || record.termination !== "running" ? "interrupted" : "complete";
    if (record.termination === "running")
      record.termination = record.finding
        ? "contract_violation"
        : record.counts.trials === config.trials
          ? "passed"
          : "budget_exhausted";
    save();
    if (
      record.trace &&
      record.finding &&
      record.termination === "contract_violation" &&
      available()
    ) {
      const result = await executeCommands(record.trace.steps.map((step) => new Command(step)));
      record.finalReplay =
        result.status === "contract_violation"
          ? same(record.finding, result.failed ? identity(result.failed) : null)
            ? "reproduced"
            : "different_failure"
          : result.status === "running" || result.status === "interrupted"
            ? "unmeasured"
            : result.status;
      if (["environment_error", "budget_exhausted", "interrupted"].includes(result.status))
        record.termination = result.status;
    }
  } catch {
    record.termination = interrupted() ? "interrupted" : "environment_error";
    if (record.finding) record.shrink = "interrupted";
  }
  save();
  return record;
}
