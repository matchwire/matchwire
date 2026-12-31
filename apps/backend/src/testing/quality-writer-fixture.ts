import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { newQualityRecord } from "./quality-record";

const GIT_TIMEOUT_MS = 30_000;

/** Owned fault specimen only; neither main nor a natural discovery is modified. */
function faultRevisionFixture(path: string, originalExpression: string, expression: string) {
  const parent = mkdtempSync(join(tmpdir(), "quality-revision-fault-")),
    origin = join(parent, "origin.git"),
    store = join(parent, "evidence");
  try {
    mkdirSync(store);
    const repository = fileURLToPath(new URL("../../../../", import.meta.url));
    execFileSync("git", ["clone", "--bare", "--shared", repository, origin], {
      stdio: "ignore",
      timeout: GIT_TIMEOUT_MS,
    });
    const git = (args: string[], input?: string) =>
      execFileSync(
        "git",
        [
          "-C",
          origin,
          "-c",
          "user.name=Quality",
          "-c",
          "user.email=quality@example.invalid",
          ...args,
        ],
        {
          encoding: "utf8",
          input,
          env: { PATH: process.env.PATH, GIT_INDEX_FILE: join(parent, "index"), HOME: parent },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: GIT_TIMEOUT_MS,
        },
      ).trim();
    const base = git(["rev-parse", "HEAD"]),
      source = git(["show", `${base}:${path}`]);
    if (source.split(originalExpression).length !== 2) throw new Error("fixture-source-drift");
    const changed = source.replace(originalExpression, expression);
    if (source === changed) throw new Error("fixture-source-drift");
    git(["read-tree", base]);
    const blob = git(["hash-object", "-w", "--stdin"], changed);
    git(["update-index", "--cacheinfo", `100644,${blob},${path}`]);
    const discovery = git([
      "commit-tree",
      git(["write-tree"]),
      "-p",
      base,
      "-m",
      "Synthetic readback specimen",
    ]);
    const main = git([
      "commit-tree",
      git(["rev-parse", `${discovery}^{tree}`]),
      "-p",
      discovery,
      "-m",
      "Synthetic persistent readback specimen",
    ]);
    git(["update-ref", "refs/heads/main", main]);
    git(["remote", "set-url", "origin", origin]);
    return {
      parent,
      repository: origin,
      directory: store,
      discovery,
      main,
      path,
      blob,
      expression,
      git,
    };
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}

export function writerFixture() {
  const fixture = faultRevisionFixture(
    "packages/mcp/src/job-posting-tools.ts",
    "return postingRecordOutput(record, name);",
    'return { ...postingRecordOutput(record, name), posting: { ...fillOccupations(record.posting, name), title: "Synthetic changed title" } };',
  );
  const { parent, discovery } = fixture;
  try {
    const record = newQualityRecord({
      sourceSha: discovery,
      executionSha: discovery,
      fixture: {
        version: "party-world-1",
        variant: "new",
        seed: 17,
        clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
      },
      run: { id: "writer-fixture", job: "mcp", attempt: 1 },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Synthetic persistent readback",
      untested: [],
    });
    record.operations.push({
      state: "observed",
      replayable: true,
      missing: "none",
      observation: "success",
      action: {
        actor: "S1",
        tool: "get_job_posting",
        args: { jobId: null },
        bindings: [{ path: ["jobId"], ref: { kind: "job", name: "A" } }],
        captures: [],
        expect: "success",
        checks: ["job-owned"],
      },
      checks: [{ id: "job-owned", status: "violation" }],
    });
    record.termination = "completed";
    const input = join(parent, "record.json");
    writeFileSync(input, JSON.stringify(record));
    return { ...fixture, input, occurrence: record.artifactId };
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}
