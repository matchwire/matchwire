import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  abort,
  cli,
  digest,
  finish,
  prepare,
  remaining,
  safePath,
} from "../harness-learning-core.ts";
import golden from "./golden-harness-learning.json";
import manifest from "../harness-learning-manifest.json";

const roots: string[] = [];
// The committed repository every fixture starts from, built once for the file.
// It holds no absolute path, so a copy is a repository of its own.
let templateRepo: string | undefined;
const template = () => {
  if (templateRepo !== undefined) return templateRepo;
  const parent = mkdtempSync(join(tmpdir(), "learning-template-"));
  const repo = join(parent, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "procedure.md"), "Existing procedure\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  ]);
  templateRepo = repo;
  return repo;
};
afterAll(() => {
  if (templateRepo !== undefined)
    rmSync(join(templateRepo, ".."), { recursive: true, force: true });
});
const fixture = () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "learning-")));
  roots.push(parent);
  const repo = join(parent, "repo");
  cpSync(template(), repo, { recursive: true });
  const cache = join(parent, "component");
  const input = {
    repo,
    cache,
    python: "/usr/bin/python3",
    material: digest("verified repair"),
    priorMs: 0,
    known: [] as string[],
    flags: ["mode:non-interactive", "depth:lightweight"],
  };
  return { parent, repo, cache, input };
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("CLI request boundary", () => {
  const runHarnessLearningCli = (source: string) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../harness-learning.ts", import.meta.url))],
      { input: source, encoding: "utf8", timeout: 10000 },
    );
  /** A fixture with an owned config, and one request of each refused shape. */
  const refusal = () => {
    const f = fixture();
    const config = join(f.repo, ".compound-engineering/config.yaml");
    mkdirSync(join(f.repo, ".compound-engineering"));
    const bytes = "docs_root: artifacts/harness-learning\n";
    writeFileSync(config, bytes);
    const run = {
      ...f.input,
      started: Date.now(),
      deadline: Date.now() + 900000,
      before: {},
      ownedConfig: true,
      runtime: "Python 3.13.3",
    };
    const { known: _known, flags: _flags, ...validRun } = run;
    const { known: _removed, ...missingKnown } = f.input;
    const requests: Record<string, unknown> = {
      null: null,
      "missing-known": { action: "prepare", input: missingKnown },
      "null-known": { action: "prepare", input: { ...f.input, known: null } },
      "string-known": { action: "prepare", input: { ...f.input, known: "" } },
      repo: { action: "prepare", input: { ...f.input, repo: 1 } },
      cache: { action: "prepare", input: { ...f.input, cache: {} } },
      "oversized-path": { action: "prepare", input: { ...f.input, repo: "a".repeat(16001) } },
      "finish-run": { action: "finish", run: {}, result: { status: "skipped", reason: "routine" } },
      "finish-result": { action: "finish", run: validRun, result: { status: "complete" } },
      "abort-run": { action: "abort", run: { ...validRun, started: "invalid" } },
    };
    const source = (kind: string) =>
      kind === "invalid-json" ? "{" : JSON.stringify(requests[kind]);
    const untouched = () => {
      expect(readFileSync(config, "utf8")).toBe(bytes);
      expect(existsSync(f.cache)).toBe(false);
      expect(existsSync(join(f.repo, "artifacts"))).toBe(false);
    };
    return { source, untouched };
  };
  it.each([
    "null",
    "missing-known",
    "null-known",
    "string-known",
    "repo",
    "cache",
    "oversized-path",
    "finish-run",
    "finish-result",
    "abort-run",
  ])("rejects %s before any lifecycle side effect", async (kind) => {
    const { source, untouched } = refusal();
    expect(await cli(source(kind))).toEqual({ status: "incomplete", reason: "invalid-request" });
    untouched();
  });
  it.each(["no-material", "known-learning"])("preserves the %s CLI outcome", (reason) => {
    const f = fixture();
    const result = runHarnessLearningCli(
      JSON.stringify({
        action: "prepare",
        input: {
          ...f.input,
          material: reason === "no-material" ? null : f.input.material,
          known: [f.input.material],
        },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "skipped", reason });
    expect(existsSync(f.cache)).toBe(false);
    expect(existsSync(join(f.repo, ".compound-engineering"))).toBe(false);
  });
});
// Offline fixture bytes are pinned in-memory; production manifest remains unchanged.
function fakeBundle() {
  const original = { ...manifest.files };
  const bodies = Object.fromEntries(
    Object.keys(original).map((path) => [
      path,
      path.endsWith(".py") ? "import sys\nsys.exit(0)\n" : `Fixture ${path}\n`,
    ]),
  );
  for (const [path, body] of Object.entries(bodies))
    manifest.files[path as keyof typeof manifest.files] = digest(body);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => new Response(bodies[url.split(`${manifest.commit}/`)[1]!]!)),
  );
  return () => Object.assign(manifest.files, original);
}
const artifact = "artifacts/harness-learning/solutions/verified.md";
const candidate = golden.candidate;
const decision = {
  status: "complete",
  reason: "Durable reasoning absent from the procedure",
  artifact,
  candidate,
};
async function ready(f = fixture(), now = () => 1000) {
  const result = await prepare(f.input, now);
  expect(result, JSON.stringify(result)).toHaveProperty("status", "ready");
  if (!("run" in result)) throw new Error("not-ready");
  return { ...f, run: result.run };
}
function document(
  repo: string,
  content = "---\ntrack: knowledge\n---\n# Verified procedure\nA bounded synthetic example.\n",
) {
  writeFileSync(join(repo, artifact), content);
}

describe("bounded learning admission", () => {
  it("never acquires or invokes AI for absent or unchanged material", async () => {
    const f = fixture();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await prepare({ ...f.input, material: null })).toMatchObject({
      status: "skipped",
      reason: "no-material",
      elapsedMs: 0,
    });
    expect(await prepare({ ...f.input, known: [f.input.material] })).toMatchObject({
      status: "skipped",
      reason: "known-learning",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    { flags: [] },
    { flags: ["mode:non-interactive"] },
    { flags: ["mode:non-interactive", "depth:full"] },
    { flags: ["mode:non-interactive", "depth:lightweight", "depth:lightweight"] },
  ])("rejects flags %j", async ({ flags }) => {
    expect(await prepare({ ...fixture().input, flags })).toMatchObject({
      status: "incomplete",
      reason: "invalid-flags",
    });
  });
  it("holds unknown time, exact deadline and actual quota", async () => {
    const f = fixture();
    expect(await prepare({ ...f.input, priorMs: null })).toMatchObject({
      status: "incomplete",
      reason: "unknown-prior-time",
      laneMs: null,
    });
    expect(await prepare({ ...f.input, priorMs: 900000 })).toMatchObject({
      status: "incomplete",
      reason: "deadline",
    });
    expect(await prepare({ ...f.input, quota: true })).toMatchObject({
      status: "incomplete",
      reason: "quota",
    });
    expect(() => remaining({ deadline: 1000 }, () => 1000)).toThrow("deadline");
    expect(remaining({ deadline: 1000 }, () => 999)).toBe(1);
  });
  it("charges preparation against the caller's original start without renewing time", async () => {
    const f = fixture();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(
      await prepare({ ...f.input, started: 1000, priorMs: 100000 }, () => 801000),
    ).toMatchObject({
      status: "incomplete",
      reason: "deadline",
      elapsedMs: 800000,
      laneMs: 900000,
    });
    expect(await prepare({ ...f.input, started: 2000 }, () => 1000)).toMatchObject({
      status: "incomplete",
      reason: "invalid-start",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("counts judgment and skipped time, retains a start across resume and sequential subjects", async () => {
    const restore = fakeBundle();
    try {
      const f = await ready();
      const skipped = await finish(
        f.run,
        { status: "skipped", reason: "routine" },
        false,
        () => 301000,
      );
      expect(skipped).toMatchObject({ status: "skipped", elapsedMs: 300000, laneMs: 300000 });
      const next = await prepare(
        { ...f.input, priorMs: 300000, material: digest("next") },
        () => 401000,
      );
      if (!("run" in next)) throw new Error("not-ready");
      expect(next.run.deadline).toBe(1001000);
      expect(
        await finish(next.run, { status: "skipped", reason: "routine" }, false, () => 1001000),
      ).toMatchObject({ status: "incomplete", reason: "deadline", laneMs: 900000 });
    } finally {
      restore();
    }
  });
});

describe("component and write boundary", () => {
  it("pins the closure's LICENSE, keeps session history out of it and rejects changed cached bytes", async () => {
    expect(Object.keys(manifest.files).filter((p) => p.includes("session-history"))).toEqual([]);
    // Every acquisition test fakes the bundle, so this literal is the one place a changed LICENSE pin shows.
    expect(manifest.files.LICENSE).toBe(
      "61d89de7646effdaba2d0a4ab7bd0eba60b4094b83efe5bc73c7940e43e93fc6",
    );
    const restore = fakeBundle();
    try {
      const f = await ready();
      document(f.repo);
      writeFileSync(join(f.cache, "LICENSE"), "changed");
      expect(await finish(f.run, decision, false, () => 2000)).toMatchObject({
        status: "incomplete",
      });
    } finally {
      restore();
    }
  });
  it("rejects acquisition digest mismatch and missing runtime before ready", async () => {
    const f = fixture();
    const fetch = vi.fn(async () => new Response("wrong"));
    vi.stubGlobal("fetch", fetch);
    expect(await prepare(f.input)).toMatchObject({
      status: "incomplete",
      reason: "component-digest",
    });
    const acquired = fetch.mock.calls.length;
    expect(acquired).toBeGreaterThan(0);
    // The bundle is still wrong, so only the order tells the two refusals apart:
    // the missing runtime is refused first, before anything more is acquired.
    const refused = await prepare({ ...f.input, python: join(f.parent, "absent") });
    expect(refused).toMatchObject({ status: "incomplete" });
    expect(refused).not.toMatchObject({ reason: "component-digest" });
    expect(fetch.mock.calls.length).toBe(acquired);
  });
  it.each([".", ".git/config", "../outside", "/absolute"])("rejects %s", (path) =>
    expect(() => safePath(fixture().repo, path)).toThrow(),
  );
  describe("a symlink on the path, whether or not its target exists", () => {
    const linked = () => {
      const f = fixture();
      symlinkSync(join(f.parent, "nowhere"), join(f.repo, "dangling"));
      mkdirSync(join(f.parent, "elsewhere"));
      symlinkSync(join(f.parent, "elsewhere"), join(f.repo, "live"));
      writeFileSync(join(f.repo, "file"), "");
      return f;
    };
    it.each(["dangling/file", "dangling", "live/x", "live"])("refuses %s", (path) =>
      expect(() => safePath(linked().repo, path)).toThrow(/^unsafe-symlink$/),
    );
    it.each(["file", "absent", "absent/x"])("returns %s", (path) => {
      const f = linked();
      expect(safePath(f.repo, path)).toBe(join(f.repo, path));
    });
    it("stops below a regular file, and not as a symlink", () => {
      const attempt = () => safePath(linked().repo, "file/child");
      expect(attempt).toThrow();
      expect(attempt).not.toThrow(/unsafe-symlink/);
    });
  });
  it("rejects symlink ancestors and conflicting config without replacing it", async () => {
    const restore = fakeBundle();
    try {
      const f = fixture();
      symlinkSync(f.parent, join(f.repo, "escape"));
      expect(() => safePath(f.repo, "escape/output")).toThrow();
      mkdirSync(join(f.repo, ".compound-engineering"));
      writeFileSync(join(f.repo, ".compound-engineering/config.yaml"), "docs_root: ../outside\n");
      expect(await prepare(f.input)).toMatchObject({ status: "incomplete" });
      expect(readFileSync(join(f.repo, ".compound-engineering/config.yaml"), "utf8")).toContain(
        "../outside",
      );
    } finally {
      restore();
    }
  });
  it.each([
    "procedure.md",
    "CONCEPTS.md",
    ".compound-engineering/config.yaml",
    "extra.md",
    "artifacts/harness-learning/solutions/extra.md",
  ])("rejects unauthorized %s and preserves it", async (path) => {
    const restore = fakeBundle();
    try {
      const f = await ready();
      document(f.repo);
      writeFileSync(join(f.repo, path), "unauthorized");
      expect(await finish(f.run, decision, false, () => 2000)).toMatchObject({
        status: "incomplete",
      });
      expect(readFileSync(join(f.repo, path), "utf8")).toBe("unauthorized");
    } finally {
      restore();
    }
  });
  it("accepts parser-safe evidence with both validators and no product trace", async () => {
    const restore = fakeBundle();
    try {
      const f = await ready();
      document(f.repo);
      expect(await finish(f.run, decision, false, () => 2000)).toMatchObject({
        status: "complete",
        candidate,
        validators: { "validate-doc-claims": "passed", "validate-frontmatter": "passed" },
        elapsedMs: 1000,
      });
      expect(existsSync(join(f.repo, ".compound-engineering/config.yaml"))).toBe(false);
    } finally {
      restore();
    }
  });
  it.each(golden.decisions)(
    "retains upstream $reason as a no-document result",
    async ({ reason }) => {
      const restore = fakeBundle();
      try {
        const f = await ready();
        expect(await finish(f.run, { status: "skipped", reason }, false, () => 2000)).toMatchObject(
          { status: "skipped", reason },
        );
      } finally {
        restore();
      }
    },
  );
  it("rejects terminal wording, incomplete candidates and unsafe YAML", async () => {
    const restore = fakeBundle();
    try {
      // Each refusal stands alone: the two malformed results sit beside a valid
      // document, and the valid result beside a document with invalid YAML.
      const refuse = async (result: unknown, content?: string) => {
        const f = await ready();
        document(f.repo, content);
        const refused = await finish(f.run, result, false, () => 2000);
        expect(refused).toMatchObject({ status: "incomplete" });
        return (refused as { reason: string }).reason;
      };
      // A schema refusal's reason is the list of its issues.
      const paths = (reason: string) =>
        (JSON.parse(reason) as { path: (string | number)[] }[]).map((issue) => issue.path);
      expect(paths(await refuse("Documentation complete"))).toEqual([[]]);
      const incomplete = paths(await refuse({ ...decision, candidate: { cause: "only" } }));
      expect(incomplete.length).toBeGreaterThan(0);
      expect(incomplete.filter(([head]) => head !== "candidate")).toEqual([]);
      expect(await refuse(decision, "---\ninvalid: [\n---\n")).toBe("invalid-yaml");
    } finally {
      restore();
    }
  });
});

it("requires one literal tracked target and rejects an output symlink", async () => {
  const restore = fakeBundle();
  try {
    for (const target of ["*.md", "missing.md"]) {
      const f = await ready();
      document(f.repo);
      expect(
        await finish(
          f.run,
          { ...decision, candidate: { ...candidate, target } },
          false,
          () => 2000,
        ),
      ).toMatchObject({ status: "incomplete", reason: "untracked-target" });
    }
    const f = await ready();
    symlinkSync(join(f.repo, "procedure.md"), join(f.repo, artifact));
    expect(await finish(f.run, decision, false, () => 2000)).toMatchObject({
      status: "incomplete",
    });
  } finally {
    restore();
  }
});
it("does not publish when a required validator is missing offline or quota arrives", async () => {
  const restore = fakeBundle();
  try {
    for (const quota of [false, true]) {
      const f = await ready();
      document(f.repo);
      rmSync(join(f.cache, "skills/ce-compound/scripts/validate-frontmatter.py"));
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("missing", { status: 404 })),
      );
      expect(await finish(f.run, decision, quota, () => 2000)).toMatchObject({
        status: "incomplete",
        reason: quota ? "quota" : "component-unavailable",
      });
      if (!quota) {
        restore();
        fakeBundle();
      }
    }
  } finally {
    restore();
  }
});

it("resumes rejected evidence with the same start and closes only on explicit abort", async () => {
  const restore = fakeBundle();
  try {
    const f = await ready();
    const retained = JSON.parse(JSON.stringify(f.run));
    document(f.repo, "---\ninvalid: [\n---\n");
    const rejected = await finish(retained, decision, false, () => 2000);
    expect(rejected).toMatchObject({
      status: "incomplete",
      reason: "invalid-yaml",
      run: { started: 1000, deadline: 901000 },
    });
    expect(existsSync(join(f.repo, ".compound-engineering/config.yaml"))).toBe(true);
    document(f.repo);
    expect(await finish(retained, decision, false, () => 3000)).toMatchObject({
      status: "complete",
      elapsedMs: 2000,
    });
    const other = await ready();
    expect(await finish(other.run, decision, true, () => 2000)).toMatchObject({
      status: "incomplete",
      reason: "quota",
    });
    expect(abort(other.run, () => 901000)).toMatchObject({
      status: "incomplete",
      reason: "aborted",
      laneMs: 900000,
    });
    expect(existsSync(join(other.repo, ".compound-engineering/config.yaml"))).toBe(false);
    const foreign = await ready();
    const config = join(foreign.repo, ".compound-engineering/config.yaml");
    writeFileSync(config, "foreign configuration");
    expect(abort(foreign.run).reason).toContain("config-cleanup-pending");
    expect(readFileSync(config, "utf8")).toBe("foreign configuration");
  } finally {
    restore();
  }
});
