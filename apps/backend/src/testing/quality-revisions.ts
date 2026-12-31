import { evidenceMetadata } from "./quality-admission";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boundedBytes,
  readBytes,
  reserveStore,
  saveJson,
  saveBytes,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { hash, envelopeSchema } from "@matchwire/evals/quality-artifacts";
import { isDeepStrictEqual } from "node:util";
import { summarizeReplay, readEvidence, producerSchema, type Admission } from "./quality-admission";
import {
  assertDistinctOutput,
  diagnosisSchema,
  diagnosisRepository,
  relevantPaths,
  contractPaths,
  finishDiagnosis,
  newDiagnosis,
  reusableDiagnosis,
  saveDiagnosis,
} from "./quality-diagnosis";
import { runQualityReplay } from "./quality-record-owner";
import { stopQualityProcess } from "./quality-process";
import { failureReason } from "./quality-resources";

/**
 * A diagnosis says only that cleanup is pending. Which step left it so, and what that step's
 * failure said, goes to stderr as one line — the diagnosis itself is an artifact and stays as is.
 */
function reportCleanupPending(step: "replay" | "command" | "worktree" | "parent", error?: unknown) {
  // A failed stop is rethrown under a fixed word; what the stop itself said is its cause.
  const inner = error instanceof Error && error.cause !== undefined ? error.cause : undefined;
  const said =
    error === undefined
      ? ""
      : `${failureReason(error)}${inner === undefined ? "" : ` (${failureReason(inner)})`}`;
  const reason = said === "" ? "" : `: ${said.slice(0, 200)}`;
  process.stderr.write(`quality-revisions cleanup pending at ${step}${reason}\n`);
}

/** Tracked argv only; bounded output and a joined process group for dependency setup too. */
export async function revisionCommand(
  cwd: string,
  argv: string[],
  signal: AbortSignal,
  setup = false,
  fetchRepository?: string,
) {
  if (signal.aborted) throw new Error("deadline");
  const child = spawn(argv[0] ?? "git", argv.slice(1), {
    cwd,
    detached: true,
    env: {
      ...(!setup &&
      argv[0] === "git" &&
      argv[3] === "fetch" &&
      argv[4] === "origin" &&
      fetchRepository &&
      process.env.GH_TOKEN
        ? {
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: `http.https://github.com/${fetchRepository}.extraheader`,
            GIT_CONFIG_KEY_1: `http.https://github.com/${fetchRepository}.git.extraheader`,
            GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${process.env.GH_TOKEN}`).toString("base64")}`,
            GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${process.env.GH_TOKEN}`).toString("base64")}`,
          }
        : {}),
      PATH: process.env.PATH,
      HOME: setup ? join(cwd, ".quality-home") : process.env.HOME,
      ...(setup
        ? {
            CI: "true",
            NODE_ENV: "test",
            LEFTHOOK: "0",
            PLAYWRIGHT_BROWSERS_PATH: join(cwd, ".quality-browsers"),
          }
        : { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, GIT_TERMINAL_PROMPT: "0" }),
    },
    stdio: ["ignore", setup ? "ignore" : "pipe", "ignore"],
  });
  let rejectStopped: (reason: Error) => void = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStopped = reject;
  });
  let output = "",
    stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= stopQualityProcess(child);
    void stopping.then(
      () => rejectStopped(new Error("command-stopped")),
      (cause: unknown) => rejectStopped(new Error("command-cleanup-failed", { cause })),
    );
  };
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
    if (Buffer.byteLength(output) > 8192) stop();
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    const code = await Promise.race([
      stopped,
      new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      }),
    ]);
    const isCommandUnavailable = signal.aborted || stopping || code !== 0;
    if (isCommandUnavailable) throw new Error("command-unavailable");
    return output.trim();
  } finally {
    signal.removeEventListener("abort", stop);
    const commandCleanup = stopping ?? stopQualityProcess(child);
    await commandCleanup.catch((cause: unknown) =>
      Promise.reject(new Error("command-cleanup-failed", { cause })),
    );
  }
}

function isForeignEvidence(copy: string, admission: Admission) {
  return existsSync(copy) && hash(readBytes(copy)) !== admission.evidence.digest;
}

export async function diagnoseRevisions(
  admission: Admission,
  options: {
    repository: string;
    directory: string;
    databaseUrl: string;
    budgetMs?: number;
    signal?: AbortSignal;
    existing?: unknown;
    reuseOnly?: boolean;
    /** The caller's own run produced `existing`: its revision need only remain in main's history. */
    sameRun?: boolean;
    temporaryParent?: string;
    onNamespace?: (prefix: string) => void;
  },
) {
  const budget = options.budgetMs ?? 1_800_000;
  if (!Number.isInteger(budget) || budget < 1 || budget > 1_800_000)
    throw new Error("invalid-budget");
  const originalFile = `${admission.occurrence}-${admission.evidence.digest.slice(7, 23)}.json`;
  let diagnosis = newDiagnosis(
    admission,
    originalFile,
    diagnosisSchema.safeParse(options.existing).success,
  );
  const parent = mkdtempSync(join(options.temporaryParent ?? tmpdir(), "quality-revisions-"));
  const abort = new AbortController(),
    stop = () => abort.abort();
  const timer = setTimeout(stop, budget);
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted) stop();
  const signal = abort.signal,
    deadline = performance.now() + budget;
  const checkouts: string[] = [];
  let preserve = false,
    reused = false;
  const git = (args: string[], at = options.repository, s = signal) =>
    revisionCommand(
      at,
      ["git", "-c", "core.hooksPath=/dev/null", ...args],
      s,
      false,
      args[0] === "fetch" && admission.origin.kind === "github"
        ? admission.origin.source.repo
        : undefined,
    );
  const retain = (file: string, value: unknown) => {
    const retainedPath = join(options.directory, file),
      bytes = boundedBytes(value);
    assertDistinctOutput(admission.evidence.path, retainedPath);
    reserveStore(options.directory, retainedPath, bytes.length, STORE_BYTES);
    saveJson(retainedPath, value);
  };
  try {
    mkdirSync(options.directory, { recursive: true });
    const original = readBytes(admission.evidence.path);
    if (hash(original) !== admission.evidence.digest) throw new Error("evidence-changed");
    const storedRecord =
      admission.origin.kind === "local"
        ? JSON.parse(original.toString())
        : producerSchema.parse(envelopeSchema.parse(JSON.parse(original.toString())).payload)
            .record;
    if (!isDeepStrictEqual(readEvidence(storedRecord), admission.record)) {
      diagnosis.pending = "incomplete";
      throw new Error("evidence-changed");
    }
    const copy = join(options.directory, originalFile);
    if (isForeignEvidence(copy, admission)) throw new Error("foreign-evidence");
    // Preserve exact bytes and digest: parsing/re-serialization is not an immutable copy.
    reserveStore(options.directory, copy, original.length, STORE_BYTES);
    if (!existsSync(copy)) saveBytes(copy, original);
    diagnosis.pending = "revision";
    if (admission.origin.kind === "github") {
      const remote = await git(["remote", "get-url", "origin"]);
      if (!diagnosisRepository(remote, admission.origin.source.repo))
        throw new Error("repository-mismatch");
    }
    await git(["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);
    diagnosis.mainSha = await git(["rev-parse", "--verify", "origin/main^{commit}"]);
    // Only a replay checks the discovery commit out. A reuse-only call never replays and its
    // reuse decision compares that commit by name alone, so it neither verifies nor fetches it:
    // on a depth-1 checkout the fetch would pull the whole history inside the caller's budget.
    if (!options.reuseOnly)
      try {
        await git(["cat-file", "-e", `${evidenceMetadata(admission.record).sourceSha}^{commit}`]);
      } catch {
        // Authenticated discovery commits can leave branch history after squash or restack.
        await git(["fetch", "origin", evidenceMetadata(admission.record).sourceSha]);
        await git(["cat-file", "-e", `${evidenceMetadata(admission.record).sourceSha}^{commit}`]);
      }
    diagnosis.resolvedMainSha = diagnosis.mainSha;
    let equivalent = false;
    const prior = diagnosisSchema.safeParse(options.existing);
    if (prior.success && prior.data.mainSha) {
      try {
        await git(["merge-base", "--is-ancestor", prior.data.mainSha, diagnosis.mainSha]);
        if (!options.sameRun) {
          // Two trees are compared by their entries alone: the writer's checkout holds no
          // blob but its own commit's and has no credential to fetch one.
          // Canon and domain conventions are contract inputs, even under docs/.
          await git([
            "diff-tree",
            "--quiet",
            "-r",
            prior.data.mainSha,
            diagnosis.mainSha,
            "--",
            ...contractPaths,
          ]);
          await git([
            "diff-tree",
            "--quiet",
            "-r",
            prior.data.mainSha,
            diagnosis.mainSha,
            "--",
            ...relevantPaths,
          ]);
        }
        equivalent = true;
      } catch {
        /* Missing history or changed dependency inputs require a recheck. */
      }
    }
    if (signal.aborted) throw new Error("deadline");
    const previous = reusableDiagnosis(options.existing, diagnosis, equivalent);
    if (previous) {
      diagnosis = previous;
      reused = true;
    } else {
      if (options.reuseOnly) throw new Error("replay-budget-exhausted");
      const store = await revisionCommand(options.repository, ["pnpm", "store", "path"], signal);
      const replay = async (revision: "source" | "main") => {
        const checkout = join(parent, revision);
        const sha =
          revision === "source" ? evidenceMetadata(admission.record).sourceSha : diagnosis.mainSha;
        if (!sha) throw new Error("missing-main");
        if (!existsSync(checkout)) {
          diagnosis.pending = "setup";
          checkouts.push(checkout);
          await git(["worktree", "add", "--detach", checkout, sha]);
          if ((await git(["rev-parse", "HEAD"], checkout)) !== sha)
            throw new Error("checkout-mismatch");
          await revisionCommand(
            checkout,
            ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store],
            signal,
            true,
          );
          await revisionCommand(
            checkout,
            ["pnpm", "turbo", "run", "build", "--filter=@matchwire/backend^..."],
            signal,
            true,
          );
          if (admission.record.schemaVersion !== 2) {
            await revisionCommand(
              checkout,
              ["pnpm", "turbo", "run", "build", "--filter=@matchwire/web"],
              signal,
              true,
            );
            await revisionCommand(
              checkout,
              [
                process.execPath,
                "apps/web-e2e/node_modules/quality-playwright/cli.js",
                "install",
                "--only-shell",
                "chromium",
              ],
              signal,
              true,
            );
          }
        }
        diagnosis.pending = "incomplete";
        if ((await git(["rev-parse", "HEAD"], checkout)) !== sha)
          throw new Error("checkout-mismatch");
        const result = await runQualityReplay(admission.record, sha, {
          databaseUrl: options.databaseUrl,
          checkout,
          signal,
          onNamespace: (prefix) => {
            options.onNamespace?.(prefix);
            saveJson(join(parent, "namespace.json"), { prefix, revision, sha });
          },
          budgetMs: Math.max(1, Math.floor(deadline - performance.now())),
          checkpoint: async (record) => saveJson(join(parent, `${revision}.json`), record),
        });
        const summary = summarizeReplay(admission.record, result, sha);
        diagnosis.attempts.push({ revision, result: summary });
        const safe = { result: summary, ...(result.record ? { record: result.record } : {}) };
        saveJson(join(parent, `${revision}.json`), safe);
        try {
          retain(`${admission.occurrence}-${sha}-${diagnosis.attempts.length}.json`, safe);
        } catch {
          diagnosis.pending = "storage";
          preserve = true;
          throw new Error("storage-unavailable");
        }
        diagnosis.pending = summary.status === "cleanup_pending" ? "cleanup" : "none";
        if (diagnosis.pending === "cleanup") {
          reportCleanupPending("replay");
          preserve = true;
          throw new Error("cleanup-pending");
        }
        saveDiagnosis(
          options.directory,
          admission.evidence.path,
          finishDiagnosis(structuredClone(diagnosis)),
        );
      };
      await replay("source");
      diagnosis.pending = "cleanup";
      try {
        await git(["worktree", "remove", "--force", join(parent, "source")]);
      } catch (error) {
        // A deadline or a failed stop is named by the outer handler.
        const stopFailed = error instanceof Error && error.message === "command-cleanup-failed";
        if (!signal.aborted && !stopFailed) reportCleanupPending("worktree", error);
        throw error;
      }
      diagnosis.pending = "none";
      if (!signal.aborted) await replay("main");
      const first = diagnosis.attempts[0]?.result.status,
        second = diagnosis.attempts[1]?.result.status;
      if (first && second && first !== second)
        for (let retry = 0; retry < 2 && !signal.aborted; retry++) await replay("main");
      if (signal.aborted) diagnosis.pending = "deadline";
    }
  } catch (error) {
    if (error instanceof Error && error.message === "command-cleanup-failed") {
      reportCleanupPending("command", error);
      diagnosis.pending = "cleanup";
      preserve = true;
    } else if (signal.aborted) diagnosis.pending = "deadline";
    else if (diagnosis.pending === "none") {
      diagnosis.pending = "storage";
      preserve = true;
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    for (const checkout of checkouts) {
      try {
        if (existsSync(checkout) && !(preserve && diagnosis.pending === "cleanup"))
          await git(
            ["worktree", "remove", "--force", checkout],
            options.repository,
            AbortSignal.timeout(30_000),
          );
      } catch (error) {
        reportCleanupPending("worktree", error);
        diagnosis.pending = "cleanup";
        preserve = true;
      }
    }
    if (!preserve) {
      try {
        rmSync(parent, { recursive: true, force: true });
      } catch (error) {
        reportCleanupPending("parent", error);
        diagnosis.pending = "cleanup";
        preserve = true;
      }
    }
    diagnosis.cleanupParent = preserve ? parent : null;
  }
  diagnosis = finishDiagnosis(diagnosis);
  let path: string | null = null;
  try {
    path = saveDiagnosis(options.directory, admission.evidence.path, diagnosis);
  } catch {
    diagnosis.pending = "storage";
    diagnosis = finishDiagnosis(diagnosis);
  }
  return { diagnosis: diagnosis, path, reused };
}
