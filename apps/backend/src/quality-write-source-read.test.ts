// The writer CLI rereads its publication source, within a bound, when a read of it gets no
// answer, and names the run whose every attempt went unanswered (docs/decisions/0223).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { artifactName, hash } from "@matchwire/evals/quality-artifacts";
import { config as githubConfig } from "@matchwire/evals/quality-github-fixture";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

const REPO = "test/repo";
const SHA = "a".repeat(40);
const RUN = 9;
// The line of a run an exception ended: its reason, where it was and what stopped it there.
const stoppedLine = (reason: string, stage: string, stop: object, reads: object[] = []) => ({
  state: "pending",
  reason,
  stage,
  ...stop,
  failedReads: reads.length,
  ...(reads.length ? { lastFailedRead: reads.at(-1) } : {}),
});
const unanswered = (operation: string, kind = "transport") => ({
  operation,
  kind,
  status: "unknown",
});
/** A run that read its source, published and stopped at the tracker it holds no token for. */
const stopped = (reads: object[] = []) =>
  stoppedLine(
    "writer-input-or-connection-unavailable",
    "scope",
    { cause: "github-writer", code: "credential" },
    reads,
  );
/** A run none of whose reads of its own run was answered. */
const sourceUnread = (count: number) =>
  stoppedLine(
    "publication-source-unread",
    "source",
    { cause: "read", read: unanswered("metadata") },
    Array.from({ length: count }, () => unanswered("metadata")),
  );

/** What the `gh` of one CLI run answers. The first `run`/`jobs` reads of its own run get no answer. */
type Answers = {
  run?: number;
  jobs?: number;
  /** No answer as bytes that are not JSON, instead of a non-zero exit. */
  garbage?: boolean;
  /** The first unanswered read also sends SIGTERM to the CLI that made it. */
  stop?: boolean;
  /** The artifact listing a restore starts with gets no answer. */
  listing?: boolean;
  /** Answers the checks refuse: another workflow's path, a job list without the job. */
  path?: string;
  rows?: { id: number; name: string }[];
};

/**
 * One record and a `gh` that writes down every read it receives, in order: `run` and `jobs`
 * for the CLI's own run, the path for any other read. The CLI holds no tracker token, so a run
 * that reaches its source publishes the pending checkpoint and stops at the connection.
 */
function world() {
  const root = mkdtempSync(join(tmpdir(), "quality-source-read-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const source = {
    repo: REPO,
    branch: "main",
    sha: SHA,
    workflow: "harness-tests.yml" as const,
    runId: RUN,
    attempt: 1,
    jobId: RUN * 10,
  };
  const occurrence = randomUUID(),
    digest = hash(Buffer.from('{"complete":"original"}'));
  const evidence = {
    id: 50,
    digest,
    kind: "quality-evidence",
    source: { ...source, runId: 7, workflow: "eval.yml", jobId: 11 },
  };
  const { jobId: _job, ...origin } = evidence.source;
  const inventory = {
    version: 1,
    source: origin,
    jobs: [11],
    evidence: [evidence],
    trials: [{ occurrence, digest, artifactId: 50, jobId: 11 }],
  };
  writeFileSync(join(root, "inventory.json"), JSON.stringify(inventory));
  writeFileSync(join(root, "diagnoses.json"), "[]");
  writeFileSync(join(root, "github.json"), JSON.stringify(githubConfig));
  writeFileSync(
    join(root, "restore.json"),
    JSON.stringify({
      id: 60,
      digest,
      kind: "quality-checkpoint",
      source: { ...source, runId: 8, jobId: 80 },
    }),
  );
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
const fs=require('fs'),s=JSON.parse(fs.readFileSync(process.env.STATE)),log=process.env.STATE+'.reads',p=process.argv.slice(2).find(x=>x.startsWith('repos/'));
const n=Number(p.split('/runs/')[1]?.split('/')[0]),now=new Date().toISOString();
const kind=n!==${RUN}?p:p.includes('/jobs?')?'jobs':'run';
const seen=fs.readFileSync(log,'utf8').split('\\n').filter(x=>x===kind).length;
fs.appendFileSync(log,kind+'\\n');
if(seen<(s[kind]??0)){if(s.stop&&seen===0)process.kill(process.ppid,'SIGTERM');if(!s.garbage)process.exit(1);process.stdout.write('<html>');process.exit(0);}
if(p.includes('/artifacts?')&&s.listing)process.exit(1);
const jobs=s.rows??[{id:n*10,run_id:n,run_attempt:1,name:'Quality writer',status:'in_progress',conclusion:null,steps:[]}];
console.log(JSON.stringify(p.includes('/jobs?')?{total_count:jobs.length,jobs}:p.includes('/runs/')?{id:n,run_attempt:1,path:s.path??'.github/workflows/harness-tests.yml',event:'workflow_dispatch',head_branch:'main',head_sha:'${SHA}',status:'in_progress',conclusion:null,created_at:now,updated_at:now}:{id:1,default_branch:'main'}));`,
    { mode: 0o700 },
  );
  let runs = 0;
  /** One writer job: the CLI on an empty store, as a runner starts it. */
  const run = (answers: Answers = {}, restore = false) => {
    const store = join(root, `store-${++runs}`),
      outputs = join(root, `outputs-${runs}`);
    writeFileSync(join(root, "state.json"), JSON.stringify(answers));
    writeFileSync(join(root, "state.json.reads"), "");
    writeFileSync(outputs, "");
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
      ],
      {
        encoding: "utf8",
        timeout: CLI_CHILD_TIMEOUT_MS,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          STATE: join(root, "state.json"),
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: REPO,
          GITHUB_RUN_ID: String(RUN),
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: outputs,
        },
      },
    );
    // Every case ends by the CLI's own exit: a stop it was sent is one it handled.
    expect({ status: result.status, signal: result.signal }, result.stderr).toEqual({
      status: 1,
      signal: null,
    });
    const file = join(store, artifactName("quality-checkpoint", source));
    const published = readFileSync(outputs, "utf8").includes(`file=${file}\n`);
    expect(existsSync(file)).toBe(published);
    return {
      stdout: JSON.parse(result.stdout.trim()),
      outputs: readFileSync(outputs, "utf8"),
      saved: published ? JSON.parse(readFileSync(file, "utf8")) : undefined,
      reads: readFileSync(join(root, "state.json.reads"), "utf8").split("\n").filter(Boolean),
    };
  };
  return { run, close: () => rmSync(root, { recursive: true, force: true }) };
}

test.each([
  ["a failed call", {}],
  ["bytes that are not JSON", { garbage: true }],
])(
  "one unanswered read of the run (%s) is reread, and the run publishes what an answered one does",
  (_name, how) => {
    const w = world();
    try {
      const answered = w.run();
      expect(answered.reads).toEqual(["run", "jobs"]);
      expect(answered.stdout).toEqual(stopped());
      expect(answered.saved.payload.qualityWrite.result.state).toBe("pending");

      const reread = w.run({ run: 1, ...how });
      expect(reread.reads).toEqual(["run", "run", "jobs"]);
      // The reread run ends where the answered one does, and its line keeps the read that failed.
      expect(reread.stdout).toEqual(
        stopped([unanswered("metadata", "garbage" in how ? "parse" : "transport")]),
      );
      expect(reread.saved).toEqual(answered.saved);
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "two unanswered reads of the job list are each reread from the run, and the third publishes",
  () => {
    const w = world();
    try {
      const third = w.run({ jobs: 2 });
      expect(third.reads).toEqual(["run", "jobs", "run", "jobs", "run", "jobs"]);
      expect(third.stdout).toEqual(stopped([unanswered("jobs"), unanswered("jobs")]));
      expect(third.saved.payload.qualityWrite.result.state).toBe("pending");
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test.each([
  ["", false],
  [" and was asked to restore", true],
])(
  "a run whose three reads all go unanswered%s publishes nothing and says so",
  (_name, restore) => {
    const w = world();
    try {
      // More unanswered reads than the bound: a fourth attempt would be written down.
      const unread = w.run({ run: 5 }, restore);
      expect(unread.reads).toEqual(["run", "run", "run"]);
      expect(unread.stdout).toEqual(sourceUnread(3));
      expect(unread.outputs).toBe("");
      expect(unread.saved).toBeUndefined();
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test.each([
  [
    "a job list without the writer's job",
    { rows: [] },
    ["run", "jobs"],
    { cause: "refusal", refusal: "publication-source" },
  ],
  [
    "another workflow's path",
    { path: ".github/workflows/eval.yml" },
    ["run"],
    { cause: "shape", shape: "path" },
  ],
])(
  "an answer the checks refuse (%s) is read once and ends as before",
  (_name, answers, reads, stop) => {
    const w = world();
    try {
      const refused = w.run(answers);
      expect(refused.reads).toEqual(reads);
      expect(refused.stdout).toEqual(
        stoppedLine("writer-input-or-connection-unavailable", "source", stop),
      );
      expect(refused.outputs).toBe("");
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "a stop during the wait ends it: no second read, nothing published",
  () => {
    const w = world();
    try {
      // Without the stop this run publishes on its second attempt (the first case above).
      const ended = w.run({ run: 1, stop: true });
      expect(ended.reads).toEqual(["run"]);
      expect(ended.stdout).toEqual(sourceUnread(1));
      expect(ended.outputs).toBe("");
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "a restore's unanswered read is not reread: the run publishes and names it unread",
  () => {
    const w = world();
    try {
      const unread = w.run({ listing: true }, true);
      expect(unread.reads.slice(0, 2)).toEqual(["run", "jobs"]);
      // The listing is the last read, and no read of this run was sent twice.
      expect(unread.reads.at(-1)).toContain("/runs/8/artifacts?");
      expect(new Set(unread.reads).size).toBe(unread.reads.length);
      expect(unread.stdout).toEqual(
        stoppedLine("restore-unread", "restore", { cause: "read", read: unanswered("metadata") }, [
          unanswered("metadata"),
        ]),
      );
      expect(unread.saved.payload.qualityWrite.predecessor.id).toBe(60);
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);
