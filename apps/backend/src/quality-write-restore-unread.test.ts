// A writer run that was asked to restore and could not read the publication names it, and the
// next run's restore follows that naming (docs/decisions/0223).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { artifactName, hash, type ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import { githubOperationFor, type GitHubProgress } from "@matchwire/evals/quality-github-writer";
import { config as githubConfig } from "@matchwire/evals/quality-github-fixture";
import { prOperation } from "./testing/quality-pr-evidence";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

const REPO = "test/repo";
const SHA = "a".repeat(40);
// The line of a run an exception ended: its reason, where it was and what stopped it there.
const stoppedLine = (reason: string, stage: string, stop: object, reads: object[] = []) => ({
  state: "pending",
  reason,
  stage,
  ...stop,
  failedReads: reads.length,
  ...(reads.length ? { lastFailedRead: reads.at(-1) } : {}),
});
const unanswered = (operation: string) => ({ operation, kind: "transport", status: "unknown" });
const refused = (refusal: string) => ({ cause: "refusal", refusal });
/** A restore one read of which got no answer. */
const unreadBy = (operation: string) =>
  stoppedLine("restore-unread", "restore", { cause: "read", read: unanswered(operation) }, [
    unanswered(operation),
  ]);
/** A restore one of the named checks refused. */
const unreadFor = (refusal: string) => stoppedLine("restore-unread", "restore", refused(refusal));
/** A run that restored, published and stopped at the tracker it holds no token for. */
const STOPPED = stoppedLine("writer-input-or-connection-unavailable", "scope", {
  cause: "github-writer",
  code: "credential",
});

/** What a read of GitHub answers: `zip:<artifact>` and `list:<run>` fail that one read. */
type Break = `zip:${number}` | `list:${number}`;

/**
 * One record, the writer progress a first run left for it, and a `gh` that serves the runs
 * and artifacts registered here. Every run of the CLI starts on an empty store, as a runner does.
 */
function world() {
  const root = mkdtempSync(join(tmpdir(), "quality-unread-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const source = (runId: number) => ({
    repo: REPO,
    branch: "main",
    sha: SHA,
    workflow: "harness-tests.yml" as const,
    runId,
    attempt: 1,
    jobId: runId * 10,
  });
  const occurrence = randomUUID(),
    digest = hash(Buffer.from('{"complete":"original"}'));
  const finding = {
    version: 1 as const,
    occurrence,
    repository: REPO,
    originalDigest: digest,
    sourceSha: SHA,
    mainSha: SHA,
    expected: "persisted",
    actual: "changed",
    cause: {
      identity: hash(Buffer.from("cause")),
      contract: "job-owned",
      path: "contract.ts",
      rationale: "confirmed",
    },
    frequency: { attempts: 1, violations: 1 },
  };
  const operation = githubOperationFor(githubConfig, finding);
  const progress: GitHubProgress = {
    version: 1,
    backend: "github",
    operation,
    finding,
    scope: githubConfig,
    owner: null,
    observed: null,
    create: "unknown",
    comment: "unexecuted",
    commentId: null,
    prepare: "unexecuted",
    preparedReference: null,
    publish: "unexecuted",
    originalReference: null,
    originalDigest: digest,
    bytes: 23,
    final: false,
    pending: "unknown",
  };
  const evidence = {
    id: 50,
    digest,
    kind: "quality-evidence",
    source: { ...source(7), workflow: "eval.yml", jobId: 11 },
  };
  const { jobId: _job, ...origin } = evidence.source;
  const inventory = {
    version: 1,
    source: origin,
    jobs: [11],
    evidence: [evidence],
    trials: [{ occurrence, digest, artifactId: 50, jobId: 11 }],
  };
  const writerName = `writer-${operation.slice(7)}.json`;
  const files = { [writerName]: JSON.stringify(progress) };
  const owner = `https://github.com/${REPO}/pull/12`,
    pr = {
      version: 1,
      repository: REPO,
      owner,
      occurrence,
      originalDigest: digest,
      operation: prOperation(REPO, owner, occurrence, digest),
      body: "confirmed evidence",
      sent: "unknown",
      id: null,
    },
    prName = `pr-${pr.operation.slice(7)}.json`;
  const state = {
    artifacts: [] as { id: number; workflow_run: { id: number } }[],
    bytes: {} as Record<number, string>,
    broken: [] as Break[],
    sha: SHA,
  };
  /** Register a writer publication the way the job's upload and receipt steps would. */
  const publish = (id: number, runId: number, bytes: Buffer, row = {}): ArtifactReceipt => {
    state.bytes[id] = join(root, `${id}.bin`);
    writeFileSync(state.bytes[id], bytes);
    state.artifacts.push({
      id,
      name: artifactName("quality-checkpoint", source(runId)),
      size_in_bytes: bytes.length,
      digest: hash(bytes),
      expired: false,
      expires_at: new Date(Date.now() + 86400_000).toISOString(),
      workflow_run: {
        id: runId,
        head_sha: SHA,
        head_branch: "main",
        repository_id: 1,
        head_repository_id: 1,
      },
      ...row,
    } as (typeof state.artifacts)[number]);
    return { id, digest: hash(bytes), source: source(runId), kind: "quality-checkpoint" };
  };
  const checkpoint = (id: number, runId: number, qualityWrite: object, row = {}) =>
    publish(
      id,
      runId,
      Buffer.from(
        JSON.stringify({
          version: 1,
          kind: "quality-checkpoint",
          source: source(runId),
          payload: { qualityWrite },
        }),
      ),
      row,
    );
  writeFileSync(join(root, "inventory.json"), JSON.stringify(inventory));
  writeFileSync(join(root, "diagnoses.json"), "[]");
  writeFileSync(join(root, "github.json"), JSON.stringify(githubConfig));
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
const fs=require('fs'),s=JSON.parse(fs.readFileSync(process.env.STATE)),p=process.argv.slice(2).find(x=>x.startsWith('repos/')),n=Number(p.split('/runs/')[1]?.split('/')[0]),now=new Date().toISOString();let v;
fs.appendFileSync(process.env.STATE+'.reads',p+'\\n');
if(p.endsWith('/zip')){const id=p.split('/').at(-2);if(s.broken.includes('zip:'+id))process.exit(1);process.stdout.write(fs.readFileSync(s.bytes[id]));process.exit(0);}
if(p.includes('/artifacts?')){if(s.broken.includes('list:'+n))process.exit(1);const a=s.artifacts.filter(x=>x.workflow_run.id===n);v={total_count:a.length,artifacts:a};}
else if(p.includes('/jobs?'))v={total_count:1,jobs:[{id:n*10,run_id:n,run_attempt:1,name:'Quality writer',status:'in_progress',conclusion:null,steps:[]}]};
else if(p.includes('/runs/'))v={id:n,run_attempt:1,path:'.github/workflows/harness-tests.yml',event:'workflow_dispatch',head_branch:'main',head_sha:s.sha,status:'in_progress',conclusion:null,created_at:now,updated_at:now};
else v={id:1,default_branch:'main'};
console.log(JSON.stringify(v));`,
    { mode: 0o700 },
  );
  /**
   * One writer job: the CLI on an empty store, then its publication registered as an artifact.
   * `early` runs it as a scope caller without a token, which stops the job at the scope read,
   * ahead of the restore.
   */
  const run = (runId: number, restore?: ArtifactReceipt, broken: Break[] = [], early = false) => {
    const store = join(root, `store-${runId}`),
      outputs = join(root, `outputs-${runId}`);
    writeFileSync(join(root, "state.json"), JSON.stringify({ ...state, broken }));
    writeFileSync(join(root, "state.json.reads"), "");
    if (restore) writeFileSync(join(root, "restore.json"), JSON.stringify(restore));
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        fileURLToPath(import.meta.resolve("tsx")),
        fileURLToPath(new URL("./testing/quality-write-cli.ts", import.meta.url)),
        "--inventory",
        join(root, "inventory.json"),
        "--diagnoses",
        join(root, "diagnoses.json"),
        ...(restore ? ["--restore", join(root, "restore.json")] : []),
        "--store",
        store,
        "--repo",
        REPO,
        "--github-config",
        join(root, "github.json"),
        ...(early ? ["--scope-caller", join(root, "github.json")] : []),
      ],
      {
        encoding: "utf8",
        timeout: CLI_CHILD_TIMEOUT_MS,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          STATE: join(root, "state.json"),
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: REPO,
          GITHUB_RUN_ID: String(runId),
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: outputs,
        },
      },
    );
    expect(result.status, result.stderr).toBe(1);
    const file = join(store, artifactName("quality-checkpoint", source(runId)));
    expect(readFileSync(outputs, "utf8")).toContain(`file=${file}\n`);
    const bytes = readFileSync(file);
    const saved = JSON.parse(bytes.toString()).payload.qualityWrite;
    return {
      stdout: JSON.parse(result.stdout.trim()),
      saved,
      reasons: saved.result.pending.map((p: { reason: string }) => p.reason),
      reads: readFileSync(join(root, "state.json.reads"), "utf8").split("\n").filter(Boolean),
      receipt: publish(1000 + runId, runId, bytes),
      restored: existsSync(join(store, writerName))
        ? readFileSync(join(store, writerName), "utf8")
        : undefined,
      restoredReport: existsSync(join(store, prName))
        ? readFileSync(join(store, prName), "utf8")
        : undefined,
    };
  };
  return {
    inventory,
    files,
    writerName,
    /** Progress only a naming publication holds: a PR report under its own name. */
    report: { [prName]: JSON.stringify(pr) },
    /** Another version of the writer progress, under the same name. */
    otherVersion: { [writerName]: JSON.stringify({ ...progress, create: "unexecuted" }) },
    checkpoint,
    run,
    /** The publication an earlier run left: the record's progress, and nothing unread. */
    earlier: (row = {}) => checkpoint(60, 8, { inventory, files }, row),
    corrupt: (id: number) => {
      const bytes = readFileSync(z(state.bytes[id]));
      bytes[bytes.length - 2] = bytes[bytes.length - 2] === 0x7d ? 0x20 : 0x7d;
      writeFileSync(z(state.bytes[id]), bytes);
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
const z = (path: string | undefined) => path ?? "";

test.each(["download", "listing", "digest", "expired"])(
  "a run that cannot read its restore (%s) names it, and the next run restores from it",
  (mode) => {
    const w = world();
    try {
      const earlier = w.earlier(mode === "expired" ? { expired: true } : {});
      if (mode === "digest") w.corrupt(60);
      const unread = w.run(
        9,
        earlier,
        mode === "download" ? ["zip:60"] : mode === "listing" ? ["list:8"] : [],
      );
      expect(unread.stdout).toEqual(
        {
          download: unreadBy("artifact-api"),
          listing: unreadBy("metadata"),
          digest: unreadFor("artifact-content-mismatch"),
          expired: unreadFor("artifact-expired"),
        }[mode],
      );
      expect(unread.saved.predecessor).toEqual(earlier);
      expect(unread.reasons).toEqual(["restore-unread"]);
      expect(unread.saved.files).toEqual({});
      expect(unread.restored).toBeUndefined();
      if (mode === "digest" || mode === "expired") return;
      // The next run is handed the naming publication and reads the named one through it.
      const next = w.run(10, unread.receipt);
      expect(next.stdout).toEqual(STOPPED);
      expect(next.restored).toBe(w.files[w.writerName]);
      expect(next.saved.files).toEqual(w.files);
      expect(next.saved).not.toHaveProperty("predecessor");
      expect(next.reasons).toEqual(["operation-in-progress"]);
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "a run that was not asked to restore publishes as before",
  () => {
    const w = world();
    try {
      const first = w.run(9);
      expect(first.stdout).toEqual(STOPPED);
      expect(first.saved).not.toHaveProperty("predecessor");
      expect(first.reasons).toEqual(["operation-in-progress"]);
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "a run stopped ahead of its restore names the publication it never tried",
  () => {
    const w = world();
    try {
      const earlier = w.earlier();
      const stopped = w.run(9, earlier, [], true);
      expect(stopped.stdout).toEqual(
        stoppedLine("restore-unread", "scope", { cause: "github-writer", code: "credential" }),
      );
      expect(stopped.saved.predecessor).toEqual(earlier);
      expect(stopped.reasons).toEqual(["restore-unread"]);
      // The same stop without a restore to name is the first run's publication.
      const first = w.run(10, undefined, [], true);
      expect(first.stdout).toEqual(
        stoppedLine("writer-input-or-connection-unavailable", "scope", {
          cause: "github-writer",
          code: "credential",
        }),
      );
      expect(first.saved).not.toHaveProperty("predecessor");
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "the naming stays on the unread publication, and moves only when the naming one is unread",
  () => {
    const w = world();
    try {
      const earlier = w.earlier();
      const first = w.run(9, earlier, ["zip:60"]);
      // The named publication is still unreadable: the chain does not grow.
      const second = w.run(10, first.receipt, ["zip:60"]);
      expect(second.stdout).toEqual(unreadBy("artifact-api"));
      expect(second.saved.predecessor).toEqual(earlier);
      // The naming publication itself is unreadable: it is the one named now.
      const third = w.run(11, second.receipt, [`zip:${second.receipt.id}`]);
      expect(third.stdout).toEqual(unreadBy("artifact-api"));
      expect(third.saved.predecessor).toEqual(second.receipt);
      // Everything reads again: two namings are followed to the progress.
      const fourth = w.run(12, third.receipt);
      expect(fourth.restored).toBe(w.files[w.writerName]);
      expect(fourth.saved.files).toEqual(w.files);
      expect(fourth.saved).not.toHaveProperty("predecessor");
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "eight namings are followed; a ninth, a naming of itself and another record's are unread",
  () => {
    const w = world();
    try {
      const naming = (id: number, runId: number, predecessor: ArtifactReceipt, record = {}) =>
        w.checkpoint(id, runId, {
          inventory: { ...w.inventory, ...record },
          files: {},
          predecessor,
        });
      let last = w.earlier();
      for (let i = 1; i <= 8; i++) last = naming(60 + i, 8 + i, last);
      const eighth = w.run(30, last);
      expect(eighth.restored).toBe(w.files[w.writerName]);
      expect(eighth.saved).not.toHaveProperty("predecessor");

      const ninth = naming(69, 17, last);
      const long = w.run(31, ninth);
      expect(long.stdout).toEqual(unreadFor("restore-predecessors"));
      expect(long.saved.predecessor).toEqual(ninth);
      expect(long.restored).toBeUndefined();

      // A publication cannot hold its own digest, so "itself" is its own artifact id.
      const self = naming(70, 18, { ...last, id: 70 });
      const loop = w.run(32, self);
      expect(loop.stdout).toEqual(unreadFor("restore-predecessors"));
      expect(loop.saved.predecessor).toEqual(self);
      expect(loop.restored).toBeUndefined();

      // A named publication of another record restores nothing and stays the one named.
      const other = w.checkpoint(71, 19, {
        inventory: { ...w.inventory, jobs: [11, 12] },
        files: w.files,
      });
      const foreign = w.run(33, naming(72, 20, other));
      expect(foreign.stdout).toEqual(unreadFor("restore-inventory"));
      expect(foreign.saved.predecessor).toEqual(other);
      expect(foreign.restored).toBeUndefined();
      expect(foreign.saved.files).toEqual({});

      // A named receipt of another repository, branch or workflow is refused before any read.
      const elsewhere = Object.entries({
        repo: "other/repo",
        branch: "next",
        workflow: "eval.yml",
      });
      // The job list is always read from matchwire's own repository, whatever `--repo` names.
      const own = [REPO, "matchwire/matchwire"];
      const counts: number[] = [];
      for (const [at, [field, value]] of elsewhere.entries()) {
        const named = { ...other, source: { ...other.source, [field]: value } };
        const away = w.run(34 + at, naming(73 + at, 21 + at, named as ArtifactReceipt));
        expect(away.stdout).toEqual(unreadFor("restore-writer-source"));
        expect(away.saved.predecessor).toEqual(named);
        expect(away.restored).toBeUndefined();
        expect(
          away.reads.filter((read) => !own.includes(read.split(/[/?]/, 3).slice(1).join("/"))),
        ).toEqual([]);
        counts.push(away.reads.length);
      }
      // Each of the three stops at the same place: after the naming publication's own reads.
      expect(new Set(counts).size).toBe(1);
      expect(foreign.reads.length).toBeGreaterThan(counts[0] ?? 0);
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "progress a naming publication holds is restored with the named one's, or kept while it is unread",
  () => {
    const w = world();
    try {
      const earlier = w.earlier();
      const naming = (id: number, runId: number, files: Record<string, string>) =>
        w.checkpoint(id, runId, { inventory: w.inventory, files, predecessor: earlier });
      const both = w.run(30, naming(61, 9, w.report));
      expect(both.restored).toBe(w.files[w.writerName]);
      expect(both.restoredReport).toBe(Object.values(w.report)[0]);
      expect(both.saved.files).toEqual({ ...w.files, ...w.report });

      // The named publication is unread: what the naming one held rides to the next run.
      const kept = w.run(31, naming(62, 10, w.report), ["zip:60"]);
      expect(kept.stdout).toEqual(unreadBy("artifact-api"));
      expect(kept.saved.predecessor).toEqual(earlier);
      expect(kept.saved.unmaterialized).toEqual(Object.entries(w.report));
      expect(kept.restoredReport).toBeUndefined();

      // Two versions of one file: neither is written, both ride on, and nothing is unread.
      const conflict = w.run(32, naming(63, 11, w.otherVersion));
      expect(conflict.stdout).toEqual(
        stoppedLine(
          "writer-input-or-connection-unavailable",
          "restore",
          refused("restore-conflicting-progress"),
        ),
      );
      expect(conflict.saved).not.toHaveProperty("predecessor");
      expect(conflict.restored).toBeUndefined();
      expect(conflict.saved.unmaterialized).toEqual([
        ...Object.entries(w.otherVersion),
        ...Object.entries(w.files),
      ]);
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);
