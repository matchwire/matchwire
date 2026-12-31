import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
  DEFAULT_POLICY,
  artifactFor,
  cli,
  digest,
  finish,
  permittedTarget,
  policySchema,
  prepare,
  releaseCache,
  retire,
  storage,
  type Policy,
} from "../harness-learning-core.ts";
import golden from "./golden-harness-learning.json";
import manifest from "../harness-learning-manifest.json";
import readerManifest from "../harness-learning-readers.json";

const roots: string[] = [];
// The committed repository every fixture starts from, built once for the file.
// It holds no absolute path, so a copy is a repository of its own.
let templateRepo: string | undefined;
const template = () => {
  if (templateRepo !== undefined) return templateRepo;
  const parent = mkdtempSync(join(tmpdir(), "learning-policy-template-"));
  const repo = join(parent, "repo");
  mkdirSync(join(repo, "agents"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  for (const file of ["procedure.md", "agents/procedure.md", "prod.tfvars"])
    writeFileSync(join(repo, file), "Existing procedure\n");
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
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "learning-policy-")));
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
let restore = () => {};
afterEach(() => {
  restore();
  restore = () => {};
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
// Offline fixture bytes are pinned in-memory; the production manifest is put back after each case.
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
  const fetch = vi.fn(
    async (url: string) => new Response(bodies[url.split(`${manifest.commit}/`)[1]!]!),
  );
  vi.stubGlobal("fetch", fetch);
  restore = () => Object.assign(manifest.files, original);
  return { bodies, fetch };
}
const bundleBytes = (bodies: Record<string, string>) =>
  Object.values(bodies).reduce((total, body) => total + Buffer.byteLength(body), 0);
const byMaterial: Policy = { ...DEFAULT_POLICY, artifactNaming: "material" };
// matchwire-infra's `permittedTarget`, as the values its harness.config.mjs writes.
const infraTargets: NonNullable<Policy["targets"]> = {
  allow: ["AGENTS.md", "LOOP.md", "README.md", "agents/", "scripts/", "docs/decisions/"],
  denySegments: [".tofu-env.sh", ".terraform"],
  denySegmentPrefixes: [".env"],
  denyNamePatterns: [
    "\\.tfvars(?:\\.|$)",
    "\\.tfstate(?:\\.|$)",
    "\\.tfplan$",
    "(?:^|\\.)backend\\.hcl$",
  ],
  denyNameWords: ["credential", "secret", "token"],
};
const document = (repo: string, artifact: string) =>
  writeFileSync(
    join(repo, artifact),
    "---\ntrack: knowledge\n---\n# Verified procedure\nA bounded synthetic example.\n",
  );
const complete = (artifact: string, target = "procedure.md") => ({
  status: "complete",
  reason: "Durable reasoning absent from the procedure",
  artifact,
  candidate: { ...golden.candidate, target },
});
async function ready(policy: Policy, f = fixture()) {
  const result = await prepare(f.input, () => 1000, policy);
  expect(result, JSON.stringify(result)).toHaveProperty("status", "ready");
  if (!("run" in result)) throw new Error("not-ready");
  return { ...f, run: result.run };
}

describe("the default policy", () => {
  it("is the schema's own value and changes nothing a caller without a policy sees", async () => {
    expect(policySchema.parse(DEFAULT_POLICY)).toEqual({
      artifactNaming: "any",
      storeBytes: null,
      targets: null,
    });
    fakeBundle();
    const f = fixture();
    const first = await prepare(f.input, () => 1000);
    const second = await prepare({ ...fixture().input }, () => 1000, DEFAULT_POLICY);
    expect(first).toHaveProperty("status", "ready");
    expect(second).toHaveProperty("status", "ready");
    expect(storage({ repo: f.repo, cache: f.cache })).toBeNull();
    expect(permittedTarget("prod.tfvars", null)).toBe(true);
  });
  it("refuses a policy of an unknown key or a wrong type", () => {
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, extra: 1 }).success).toBe(false);
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, storeBytes: 0 }).success).toBe(false);
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, artifactNaming: "digest" }).success).toBe(
      false,
    );
    expect(
      policySchema.safeParse({ ...DEFAULT_POLICY, targets: { allow: ["agents/"] } }).success,
    ).toBe(false);
  });
});

describe("the record named by its material", () => {
  it("admits only the material's own name at finish", async () => {
    fakeBundle();
    const f = await ready(byMaterial);
    const named = artifactFor(f.input.material);
    expect(named).toBe(`artifacts/harness-learning/solutions/${f.input.material}.md`);
    const other = "artifacts/harness-learning/solutions/verified.md";
    document(f.repo, other);
    expect(await finish(f.run, complete(other), false, () => 2000, byMaterial)).toMatchObject({
      status: "incomplete",
      reason: "artifact-location",
    });
    rmSync(join(f.repo, other));
    document(f.repo, named);
    expect(await finish(f.run, complete(named), false, () => 2000, byMaterial)).toMatchObject({
      status: "complete",
      artifact: named,
    });
  });
  it("starts nothing for a material that is not a digest or already has its record", async () => {
    const { fetch } = fakeBundle();
    const plain = fixture();
    expect(
      await prepare({ ...plain.input, material: "a repair" }, () => 1000, byMaterial),
    ).toMatchObject({ status: "incomplete", reason: "invalid-material" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await prepare({ ...plain.input, material: "a repair" }, () => 1000)).toHaveProperty(
      "status",
      "ready",
    );
    const held = fixture();
    mkdirSync(join(held.repo, "artifacts/harness-learning/solutions"), { recursive: true });
    document(held.repo, artifactFor(held.input.material));
    fetch.mockClear();
    // An unusable runtime would be the refusal if the record were looked for after it.
    expect(
      await prepare({ ...held.input, python: "relative-python" }, () => 1000, byMaterial),
    ).toMatchObject({ status: "incomplete", reason: "existing-material-artifact" });
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(held.cache)).toBe(false);
    expect(() => artifactFor("../escape")).toThrow();
  });
});

describe("the store ceiling", () => {
  it("counts the solutions root and the component cache together", async () => {
    const { bodies } = fakeBundle();
    const size = bundleBytes(bodies);
    const roomy: Policy = { ...DEFAULT_POLICY, storeBytes: size + 4096 };
    const f = await ready(roomy);
    expect(storage(f.run, roomy)).toBe(size);
    const artifact = "artifacts/harness-learning/solutions/verified.md";
    document(f.repo, artifact);
    expect(storage(f.run, roomy)).toBeGreaterThan(size);
    writeFileSync(join(f.repo, "artifacts/harness-learning/solutions/stray.bin"), "x".repeat(8192));
    expect(await finish(f.run, complete(artifact), false, () => 2000, roomy)).toMatchObject({
      status: "incomplete",
      reason: "storage-capacity-exceeded",
    });
  });
  it("refuses the acquisition that would cross it and leaves no partial cache entry behind it", async () => {
    const { bodies } = fakeBundle();
    const tight: Policy = { ...DEFAULT_POLICY, storeBytes: bundleBytes(bodies) - 1 };
    const f = fixture();
    expect(await prepare(f.input, () => 1000, tight)).toMatchObject({
      status: "incomplete",
      reason: "storage-capacity-exceeded",
    });
    const last = Object.keys(manifest.files).at(-1)!;
    expect(existsSync(join(f.cache, last))).toBe(false);
    expect(await prepare(fixture().input, () => 1000)).toHaveProperty("status", "ready");
  });
  it("counts what an interrupted save left in the cache", () => {
    const f = fixture();
    const abandoned = join(f.cache, ".quality-save-abandoned");
    mkdirSync(abandoned, { recursive: true });
    writeFileSync(join(abandoned, "result.json"), "0123456789");
    const at = (storeBytes: number) =>
      storage({ repo: f.repo, cache: f.cache }, { ...DEFAULT_POLICY, storeBytes });
    expect(at(10)).toBe(10);
    expect(() => at(9)).toThrow("storage-capacity-exceeded");
  });
  it("refuses a store reached through a symlink", () => {
    const f = fixture();
    const real = join(f.parent, "elsewhere");
    mkdirSync(real);
    mkdirSync(join(f.repo, "artifacts"));
    symlinkSync(real, join(f.repo, "artifacts/harness-learning"));
    const policy: Policy = { ...DEFAULT_POLICY, storeBytes: 1024 };
    expect(() => storage({ repo: f.repo, cache: f.cache }, policy)).toThrow("unsafe-symlink");
    const aliased = join(f.parent, "alias");
    mkdirSync(join(f.parent, "cache-real"));
    symlinkSync(join(f.parent, "cache-real"), aliased);
    expect(() => storage({ repo: fixture().repo, cache: aliased }, policy)).toThrow("unsafe-store");
  });
});

describe("the permitted targets", () => {
  // The rows of matchwire-infra's own table (scripts/harness-learning.test.mts), read on 2026-11-20.
  it.each([
    ["AGENTS.md", true],
    ["LOOP.md", true],
    ["README.md", true],
    ["agents/skills/compound-learning/SKILL.md", true],
    ["scripts/harness-learning.mts", true],
    ["docs/decisions/0006-harness.md", true],
    ["environments/prod/main.tf", false],
    ["docs/README.md", false],
    ["package.json", false],
    ["environments/prod/terraform.tfvars", false],
    ["scripts/prod.tfvars.json", false],
    ["scripts/terraform.tfstate", false],
    ["scripts/terraform.tfstate.backup", false],
    ["scripts/prod.tfplan", false],
    ["scripts/backend.hcl", false],
    ["scripts/prod.backend.hcl", false],
    ["scripts/.env", false],
    ["scripts/.env.local/readme.md", false],
    ["scripts/.terraform/modules.json", false],
    ["agents/.tofu-env.sh", false],
    ["scripts/aws-credentials.md", false],
    ["scripts/SECRET-rotation.md", false],
    ["agents/skills/Token/SKILL.md", true],
    ["agents/skills/x/token.md", false],
    ["agentsx/file.md", false],
  ])("judges %s as %s", (target, expected) => {
    expect(permittedTarget(target, infraTargets)).toBe(expected);
  });
  it("refuses a protected target at finish and admits a permitted one", async () => {
    fakeBundle();
    const policy: Policy = { ...DEFAULT_POLICY, targets: infraTargets };
    const artifact = "artifacts/harness-learning/solutions/verified.md";
    for (const [target, outcome] of [
      ["prod.tfvars", { status: "incomplete", reason: "protected-target" }],
      ["procedure.md", { status: "incomplete", reason: "protected-target" }],
      ["agents/procedure.md", { status: "complete" }],
    ] as const) {
      const f = await ready(policy);
      document(f.repo, artifact);
      expect(
        await finish(f.run, complete(artifact, target), false, () => 2000, policy),
      ).toMatchObject(outcome);
    }
    const open = await ready(DEFAULT_POLICY);
    document(open.repo, artifact);
    expect(
      await finish(open.run, complete(artifact, "prod.tfvars"), false, () => 2000),
    ).toMatchObject({
      status: "complete",
    });
  });
});

describe("retire", () => {
  const day = 86400000;
  const receipt = (f: ReturnType<typeof fixture>, over: Record<string, unknown> = {}) => {
    const path = join(f.repo, artifactFor(f.input.material));
    mkdirSync(join(f.repo, "artifacts/harness-learning/solutions"), { recursive: true });
    writeFileSync(path, "record\n");
    return {
      path,
      receipt: {
        operation: "operation-1",
        material: f.input.material,
        artifactDigest: digest("record\n"),
        completedAt: 0,
        reconciled: true,
        pending: false,
        ...over,
      },
    };
  };
  it.each([
    ["no receipt", null],
    ["a pending receipt", { pending: true }],
    ["an unreconciled receipt", { reconciled: false }],
    ["a receipt one millisecond inside seven days", { completedAt: 1 }],
  ])("keeps the record for %s", (_name, over) => {
    const f = fixture();
    const made = receipt(f, over ?? {});
    expect(retire(f.repo, over === null ? null : made.receipt, () => 7 * day)).toEqual({
      status: "skipped",
      reason: "retention-protected",
      deletedBytes: 0,
    });
    expect(existsSync(made.path)).toBe(true);
  });
  it("deletes exactly the receipt's own record at seven days, and is idempotent", () => {
    const f = fixture();
    const made = receipt(f);
    const stranger = join(f.repo, "artifacts/harness-learning/solutions/other.md");
    writeFileSync(stranger, "other\n");
    expect(retire(f.repo, made.receipt, () => 7 * day)).toEqual({
      status: "complete",
      operation: "operation-1",
      material: f.input.material,
      deletedBytes: 7,
    });
    expect(existsSync(made.path)).toBe(false);
    expect(existsSync(stranger)).toBe(true);
    expect(retire(f.repo, made.receipt, () => 7 * day)).toMatchObject({
      status: "skipped",
      reason: "already-absent",
    });
  });
  it("reads a record of 8 MiB and refuses one byte more, keeping it", () => {
    const limit = 8 * 1024 * 1024;
    const sized = (bytes: number) => {
      const f = fixture();
      const record = Buffer.alloc(bytes);
      const made = receipt(f, { artifactDigest: digest(record) });
      writeFileSync(made.path, record);
      return { ...made, retire: () => retire(f.repo, made.receipt, () => 7 * day) };
    };
    expect(sized(limit).retire()).toMatchObject({ status: "complete", deletedBytes: limit });
    const over = sized(limit + 1);
    expect(over.retire).toThrow("storage-capacity-exceeded");
    expect(existsSync(over.path)).toBe(true);
  });
  it("stops on a record whose bytes are not the receipt's", () => {
    const f = fixture();
    const made = receipt(f, { artifactDigest: digest("another record\n") });
    expect(() => retire(f.repo, made.receipt, () => 7 * day)).toThrow(
      "retention-ownership-changed",
    );
    expect(existsSync(made.path)).toBe(true);
  });
});

describe("release-cache", () => {
  const filled = () => {
    const f = fixture();
    const write = (path: string, body: string) => {
      mkdirSync(join(f.cache, path, ".."), { recursive: true });
      writeFileSync(join(f.cache, path), body);
    };
    const original = { judgment: { ...manifest.files }, readers: { ...readerManifest.files } };
    restore = () => {
      Object.assign(manifest.files, original.judgment);
      Object.assign(readerManifest.files, original.readers);
    };
    let bytes = 0;
    for (const files of [manifest.files, readerManifest.files] as Record<string, string>[])
      for (const path of Object.keys(files)) {
        const body = `Fixture ${path}\n`;
        files[path] = digest(body);
        if (!existsSync(join(f.cache, path))) bytes += Buffer.byteLength(body);
        write(path, body);
      }
    return { ...f, write, bytes };
  };
  it("keeps a cache still joined or referenced", () => {
    const f = filled();
    expect(releaseCache(f.cache, false, 0)).toEqual({ status: "skipped", reason: "cache-in-use" });
    expect(releaseCache(f.cache, true, 1)).toEqual({ status: "skipped", reason: "cache-in-use" });
    expect(existsSync(f.cache)).toBe(true);
  });
  it("removes a cache holding only the pinned files of both bundles", () => {
    const f = filled();
    expect(releaseCache(f.cache, true, 0)).toEqual({
      status: "complete",
      component: manifest.commit,
      deletedBytes: f.bytes,
    });
    expect(existsSync(f.cache)).toBe(false);
    expect(releaseCache(f.cache, true, 0)).toEqual({ status: "skipped", reason: "already-absent" });
  });
  it("removes a cache as prepare left it, with no staging beside the files", async () => {
    const { bodies } = fakeBundle();
    const { cache } = await ready(DEFAULT_POLICY);
    expect(releaseCache(cache, true, 0)).toMatchObject({
      status: "complete",
      deletedBytes: bundleBytes(bodies),
    });
  });
  it("leaves no staging in the cache when a save fails", async () => {
    const { bodies } = fakeBundle();
    const f = fixture();
    const first = Object.keys(manifest.files)[0]!;
    // A directory that takes the file's place during the download makes the final rename fail.
    vi.stubGlobal("fetch", async () => {
      mkdirSync(join(f.cache, first, "occupied"), { recursive: true });
      return new Response(bodies[first]!);
    });
    expect(await prepare(f.input, () => 1000)).toHaveProperty("status", "incomplete");
    expect(readdirSync(f.cache, { recursive: true }).sort()).toEqual([
      ...first.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/")),
      `${first}/occupied`,
    ]);
  });
  it.each([
    ["a file no bundle pins", "skills/ce-compound/notes.md"],
    ["a directory no bundle pins", "elsewhere/file.md"],
  ])("removes nothing when it holds %s", (_name, path) => {
    const f = filled();
    f.write(path, "foreign\n");
    expect(() => releaseCache(f.cache, true, 0)).toThrow("foreign-cache-entry");
    expect(existsSync(join(f.cache, "LICENSE"))).toBe(true);
  });
  it("removes nothing when a pinned file's bytes changed", () => {
    const f = filled();
    f.write("LICENSE", "changed\n");
    expect(() => releaseCache(f.cache, true, 0)).toThrow("foreign-cache-entry");
    expect(existsSync(f.cache)).toBe(true);
  });
});

describe("the request boundary of the two maintenance actions", () => {
  it("answers retire and release-cache and refuses their malformed forms", async () => {
    const f = fixture();
    expect(await cli(JSON.stringify({ action: "retire", repo: f.repo, receipt: null }))).toEqual({
      status: "skipped",
      reason: "retention-protected",
      deletedBytes: 0,
    });
    expect(
      await cli(
        JSON.stringify({ action: "release-cache", cache: f.cache, joined: true, references: 0 }),
      ),
    ).toEqual({ status: "skipped", reason: "already-absent" });
    for (const request of [
      { action: "retire", repo: f.repo },
      { action: "retire", repo: f.repo, receipt: { material: "not-a-digest" } },
      { action: "release-cache", cache: f.cache, joined: "yes", references: 0 },
      { action: "release-cache", cache: f.cache, joined: true, references: -1 },
      { action: "release", cache: f.cache },
    ])
      expect(await cli(JSON.stringify(request))).toEqual({
        status: "incomplete",
        reason: "invalid-request",
      });
  });
  it("names a maintenance refusal by its own word on the result line, and never by a path", () => {
    const f = fixture();
    const send = (request: unknown) => {
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../harness-learning.ts", import.meta.url))],
        {
          input: JSON.stringify(request),
          encoding: "utf8",
          timeout: 20000,
          env: { ...process.env, MW_REPO_ROOT: f.repo },
        },
      );
      expect(result.status).toBe(1);
      return JSON.parse(result.stdout);
    };
    mkdirSync(join(f.repo, "artifacts/harness-learning/solutions"), { recursive: true });
    writeFileSync(join(f.repo, artifactFor(f.input.material)), "another record\n");
    expect(
      send({
        action: "retire",
        repo: f.repo,
        receipt: {
          operation: "operation-1",
          material: f.input.material,
          artifactDigest: digest("record\n"),
          completedAt: 0,
          reconciled: true,
          pending: false,
        },
      }),
    ).toEqual({ status: "incomplete", reason: "retention-ownership-changed" });
    mkdirSync(f.cache);
    writeFileSync(join(f.cache, "stranger.md"), "foreign\n");
    expect(send({ action: "release-cache", cache: f.cache, joined: true, references: 0 })).toEqual({
      status: "incomplete",
      reason: "foreign-cache-entry",
    });
    // A filesystem error's message carries a path: it stays the fixed word.
    expect(
      send({
        action: "retire",
        repo: join(f.parent, "absent"),
        receipt: {
          operation: "operation-1",
          material: f.input.material,
          artifactDigest: digest("record\n"),
          completedAt: 0,
          reconciled: true,
          pending: false,
        },
      }),
    ).toEqual({ status: "incomplete", reason: "maintenance-failed" });
  });
});

describe("the programs the helper starts", () => {
  it("are git, find and the two runtimes a request names — nothing a repository configures", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../harness-learning-core.ts", import.meta.url)),
      "utf8",
    );
    // Two spawn sites, both `execFileSync(executable, args, …)`: no shell, no other spawner.
    // The one spawner is imported under its own name and named three times in all — the
    // import and the two calls — so an alias (`const run = execFileSync`) is a fourth.
    expect(source.match(/^import .* from "node:child_process";$/gm)).toEqual([
      'import { execFileSync } from "node:child_process";',
    ]);
    expect(source.match(/\bexecFileSync\b/g)).toHaveLength(3);
    expect(source).not.toMatch(/child_process"\)|import\(/);
    expect(source.match(/execFileSync\(/g)).toHaveLength(2);
    expect(source.match(/execFileSync\(executable, args, \{/g)).toHaveLength(2);
    expect(source).not.toMatch(/\b(?:exec|execSync|execFile|spawn|spawnSync|fork)\(/);
    const first = (name: string) =>
      [...source.matchAll(new RegExp(`\\b${name}\\(\\s*(?:run,\\s*)?([^,\\s)]+)`, "g"))]
        .map((match) => match[1])
        // A declaration's first token is a parameter name with its colon, not an argument.
        .filter((value) => !value?.endsWith(":"));
    expect([...new Set(first("command"))].sort()).toEqual(['"git"', "input.python", "run.python"]);
    expect([...new Set(first("execute"))].sort()).toEqual(['"find"', "input.bash", "input.python"]);
  });
});
