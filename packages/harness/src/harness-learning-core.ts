import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { frontmatter } from "micromark-extension-frontmatter";
import { parseDocument } from "yaml";
import { z } from "zod";
import manifest from "./harness-learning-manifest.json" with { type: "json" };
import readerManifest from "./harness-learning-readers.json" with { type: "json" };
import {
  component,
  learningDecision,
  learningPaths,
  runSchema,
} from "./harness-learning-contract.ts";
export {
  component,
  learningCandidate,
  learningDecision,
  runSchema,
} from "./harness-learning-contract.ts";
import { DOCUMENT_BYTES, readBytes, reserveStore, saveBytes } from "./harness-learning-storage.ts";

const ROOT = "artifacts/harness-learning";
const CONFIG = ".compound-engineering/config.yaml";
const CONFIG_BYTES = `docs_root: ${ROOT}\n`;
export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Clock = () => number;
const field = z.string().max(16000);
const text = field.trim().min(1);
const path = field.min(1);
const paths = { repo: path, cache: path, python: path };
const materialHash = z.string().regex(/^[a-f0-9]{64}$/);
const rule = z.string().min(1).max(200);
const targetsSchema = z.strictObject({
  allow: z.array(rule).max(200),
  denySegments: z.array(rule).max(200),
  denySegmentPrefixes: z.array(rule).max(200),
  denyNamePatterns: z.array(rule).max(200),
  denyNameWords: z.array(rule).max(200),
});
/**
 * What a repository may tighten. The defaults are this tree's own behaviour: any
 * `.md` name under the solutions root, no store ceiling, any tracked target.
 */
export const policySchema = z.strictObject({
  artifactNaming: z.enum(["any", "material"]),
  storeBytes: z.number().int().positive().nullable(),
  targets: targetsSchema.nullable(),
});
export type Policy = z.infer<typeof policySchema>;
export const DEFAULT_POLICY: Policy = { artifactNaming: "any", storeBytes: null, targets: null };
const receiptSchema = z.strictObject({
  operation: text,
  material: materialHash,
  artifactDigest: materialHash,
  completedAt: z.number().finite(),
  reconciled: z.boolean(),
  pending: z.boolean(),
});
const allowanceSchema = z.strictObject({
  started: z.number().finite(),
  deadline: z.number().finite(),
  priorMs: z.number().nonnegative().finite(),
});
const inputSchema = z.strictObject({
  ...learningPaths,
  material: field.nullable(),
  priorMs: z.number().nullable(),
  started: z.number().nonnegative().finite().optional(),
  flags: z.array(field),
  known: z.array(field),
  quota: z.boolean().optional(),
  allowance: allowanceSchema.optional(),
});
type Input = z.infer<typeof inputSchema>;
export type Run = z.infer<typeof runSchema>;
const localReferenceSchema = z.strictObject({
  file: text,
  revision: text,
  checkedAt: z.number(),
  material: text.nullable(),
  status: z.enum(["pending", "assessed"]),
});
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const selectionSchema = z.strictObject({ file: path, start: fingerprint, end: fingerprint });
const sourceSnapshot = z.strictObject({
  file: path,
  bytes: z.number().int().positive(),
  sha256: fingerprint,
});
const streamedInput = z.strictObject({
  started: z.number().finite(),
  deadline: z.number().finite(),
  sources: z.array(sourceSnapshot).max(100),
});
const SOURCE_BYTES = 1024 * 1024 * 1024;
const STREAM_MS = 180000;
const localInputSchema = z.strictObject({
  ...paths,
  bash: path,
  roots: z.array(path).min(1).max(20),
  files: z.array(path).min(1).max(100),
  boundariesOnly: z.boolean().optional(),
  boundaryRole: z.enum(["user", "assistant", "system", "developer"]).optional(),
  streamed: streamedInput.optional(),
  selections: z.array(selectionSchema).max(100).optional(),
  worktrees: z.array(path).min(1).max(100),
  sessions: z.array(text).min(1).max(100),
  platform: z.enum(["claude", "codex"]),
  target: text,
  since: z.iso.datetime(),
  until: z.iso.datetime(),
  priorMs: z.number().nullable(),
  allowance: allowanceSchema.optional(),
  quota: z.boolean().optional(),
  previous: z
    .strictObject({
      scope: text,
      references: z.array(localReferenceSchema).max(1000),
    })
    .optional(),
});
const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("prepare"), input: inputSchema }),
  z.strictObject({ action: z.literal("local-read"), input: localInputSchema }),
  z.strictObject({
    action: z.literal("finish"),
    run: runSchema,
    result: learningDecision,
    quota: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("abort"), run: runSchema }),
  z.strictObject({ action: z.literal("retire"), repo: path, receipt: receiptSchema.nullable() }),
  z.strictObject({
    action: z.literal("release-cache"),
    cache: path,
    joined: z.boolean(),
    references: z.number().int().nonnegative(),
  }),
]);
export const artifactFor = (material: string) =>
  `${ROOT}/solutions/${materialHash.parse(material)}.md`;
/** Both managed roots count, including unrecognized entries and interrupted staging. */
export function storage(
  run: Pick<Run, "repo" | "cache">,
  policy: Policy = DEFAULT_POLICY,
  additional = 0,
) {
  if (policy.storeBytes === null) return null;
  let total = additional;
  for (const root of [safePath(run.repo, ROOT), resolve(run.cache)]) {
    if (!existsSync(root)) continue;
    if (realpathSync(root) !== root) throw new Error("unsafe-store");
    total += reserveStore(root, "", 0, policy.storeBytes - total);
  }
  if (total > policy.storeBytes) throw new Error("storage-capacity-exceeded");
  return total;
}
/** A tracked file is not by itself a permitted target where a repository names its own. */
export function permittedTarget(target: string, targets: Policy["targets"]) {
  if (!targets) return true;
  const parts = target.split(/[\\/]/);
  const name = parts.at(-1) ?? "";
  if (
    parts.some(
      (part) =>
        targets.denySegments.includes(part) ||
        targets.denySegmentPrefixes.some((prefix) => part.startsWith(prefix)),
    ) ||
    targets.denyNamePatterns.some((source) => new RegExp(source).test(name)) ||
    targets.denyNameWords.some((word) => name.toLowerCase().includes(word.toLowerCase()))
  )
    return false;
  return targets.allow.some((entry) =>
    entry.endsWith("/") ? target.startsWith(entry) : target === entry,
  );
}
/** Receipts are supplied by trusted runtime continuation, never the AI artifact. */
export function retire(
  repo: string,
  receipt: z.infer<typeof receiptSchema> | null,
  now: Clock = Date.now,
) {
  if (
    !receipt ||
    receipt.pending ||
    !receipt.reconciled ||
    now() - receipt.completedAt < 7 * 86400000
  )
    return { status: "skipped" as const, reason: "retention-protected", deletedBytes: 0 };
  const target = safePath(realpathSync(repo), artifactFor(receipt.material));
  if (!existsSync(target))
    return { status: "skipped" as const, reason: "already-absent", deletedBytes: 0 };
  const bytes = readBytes(target);
  if (digest(bytes) !== receipt.artifactDigest) throw new Error("retention-ownership-changed");
  unlinkSync(target);
  return {
    status: "complete" as const,
    operation: receipt.operation,
    material: receipt.material,
    deletedBytes: bytes.length,
  };
}
/** Only the pinned files of the two bundles are this cache's; anything else stops the removal. */
export function releaseCache(cache: string, joined: boolean, references: number) {
  if (!joined || references !== 0) return { status: "skipped" as const, reason: "cache-in-use" };
  const root = resolve(cache);
  if (!existsSync(root)) return { status: "skipped" as const, reason: "already-absent" };
  if (realpathSync(root) !== root) throw new Error("unsafe-cache");
  const pinned: Record<string, string> = { ...readerManifest.files, ...manifest.files };
  let bytes = 0;
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const target = safePath(root, relative(root, join(directory, name)));
      if (lstatSync(target).isDirectory()) {
        if (!Object.keys(pinned).some((file) => file.startsWith(`${relative(root, target)}/`)))
          throw new Error("foreign-cache-entry");
        walk(target);
      } else {
        const content = readBytes(target);
        if (digest(content) !== pinned[relative(root, target)])
          throw new Error("foreign-cache-entry");
        bytes += content.length;
      }
    }
  };
  walk(root);
  rmSync(root, { recursive: true });
  return { status: "complete" as const, component, deletedBytes: bytes };
}
export function remaining(run: Pick<Run, "deadline">, now: Clock = Date.now) {
  const left = run.deadline - now();
  if (!(left > 0)) throw new Error("deadline");
  return Math.min(left, 900000);
}
/** How long a reader handed stdin may stay silent before it is stopped and started once more. */
const STDIN_ANSWER_MS = 15000;
function validateAllowance(
  run: { started: number; deadline: number; priorMs: number | null },
  now: Clock,
) {
  if (run.priorMs === null || !Number.isFinite(run.priorMs) || run.priorMs < 0)
    throw new Error("unknown-prior-time");
  if (
    !Number.isFinite(run.started) ||
    run.started > now() ||
    run.deadline !== run.started + 900000 - run.priorMs
  )
    throw new Error("invalid-allowance");
  remaining(run, now);
}
function command(
  run: Pick<Run, "repo" | "deadline">,
  executable: string,
  args: string[],
  now: Clock,
) {
  return execFileSync(executable, args, {
    cwd: run.repo,
    timeout: remaining(run, now),
    maxBuffer: DOCUMENT_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
}
/** No symlink ancestor is admitted, including an internal alias. */
export function safePath(root: string, path: string) {
  if (isAbsolute(path) || path.split(/[\\/]/).some((p) => p === ".." || p === ".git"))
    throw new Error("unsafe-path");
  const target = resolve(root, path);
  if (!relative(root, target) || relative(root, target).startsWith(".."))
    throw new Error("unsafe-path");
  let cursor = root;
  for (const part of relative(root, target).split("/")) {
    cursor = join(cursor, part);
    // `lstat` reads the link itself: a symlink whose target is gone is still a symlink.
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("unsafe-symlink");
  }
  return target;
}
function yaml(source: string) {
  const parsed = parseDocument(source);
  if (parsed.errors.length) throw new Error("invalid-yaml");
  return parsed.toJS({ maxAliasCount: 0 });
}
function snapshot(run: Pick<Run, "repo" | "deadline">, now: Clock) {
  const result: Record<string, string> = {
    head: command(run, "git", ["rev-parse", "HEAD"], now),
    tracked: digest(command(run, "git", ["diff", "HEAD", "--binary", "--no-ext-diff"], now)),
    untracked: digest(
      command(run, "git", ["ls-files", "--others", "--exclude-standard", "-z"], now)
        .split("\0")
        .filter((p) => p !== CONFIG && !p.startsWith(`${ROOT}/solutions/`))
        .sort()
        .join("\0"),
    ),
  };
  const walk = (path: string) => {
    const full = safePath(run.repo, path);
    if (!existsSync(full)) {
      result[path] = "absent";
      return;
    }
    if (lstatSync(full).isDirectory())
      for (const entry of readdirSync(full).sort()) walk(`${path}/${entry}`);
    else result[path] = digest(readBytes(full));
  };
  for (const path of [CONFIG, "CONCEPTS.md", `${ROOT}/solutions`]) walk(path);
  return result;
}
export async function acquire(
  run: Pick<Run, "repo" | "cache" | "deadline">,
  now: Clock = Date.now,
  bundle: { repository: string; commit: string; files: Record<string, string> } = manifest,
  policy: Policy = DEFAULT_POLICY,
) {
  if (resolve(run.cache) === run.repo || !relative(run.repo, resolve(run.cache)).startsWith(".."))
    throw new Error("cache-must-be-external");
  mkdirSync(run.cache, { recursive: true });
  if (realpathSync(run.cache) !== resolve(run.cache)) throw new Error("unsafe-cache");
  storage(run, policy);
  for (const [path, expected] of Object.entries(bundle.files)) {
    const target = safePath(run.cache, path);
    if (!existsSync(target)) {
      const response = await fetch(
        `https://raw.githubusercontent.com/${bundle.repository}/${bundle.commit}/${path}`,
        { signal: AbortSignal.timeout(remaining(run, now)) },
      );
      if (!response.ok || !response.body) throw new Error("component-unavailable");
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > DOCUMENT_BYTES) throw new Error("component-too-large");
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel();
      }
      const bytes = Buffer.concat(chunks);
      if (digest(bytes) !== expected) throw new Error("component-digest");
      storage(run, policy, bytes.length);
      saveBytes(target, bytes);
      storage(run, policy);
    }
    if (digest(readBytes(target)) !== expected) throw new Error("component-digest");
    remaining(run, now);
  }
}
export async function prepare(
  input: Input,
  now: Clock = Date.now,
  policy: Policy = DEFAULT_POLICY,
) {
  const started = input.allowance?.started ?? input.started ?? now();
  const identity = { material: input.material, component };
  const elapsedMs = input.allowance ? Math.max(0, now() - started) : 0;
  if (!input.material)
    return {
      status: "skipped" as const,
      reason: "no-material",
      ...identity,
      elapsedMs,
      laneMs: input.priorMs === null ? null : input.priorMs + elapsedMs,
    };
  if (input.known.includes(input.material))
    return {
      status: "skipped" as const,
      reason: "known-learning",
      ...identity,
      elapsedMs,
      laneMs: input.priorMs === null ? null : input.priorMs + elapsedMs,
    };
  const run: Run = {
    repo: resolve(input.repo),
    cache: resolve(input.cache),
    python: input.python,
    material: input.material,
    started,
    priorMs: input.priorMs,
    deadline: input.allowance?.deadline ?? started + 900000 - (input.priorMs ?? 900000),
    before: {},
    ownedConfig: false,
    runtime: "unknown",
  };
  try {
    if (started > now()) throw new Error("invalid-start");
    run.repo = realpathSync(input.repo);
    if (input.priorMs === null || !Number.isFinite(input.priorMs) || input.priorMs < 0)
      throw new Error("unknown-prior-time");
    if (input.allowance && input.allowance.priorMs !== input.priorMs)
      throw new Error("invalid-allowance");
    validateAllowance(run, now);
    if (input.quota) throw new Error("quota");
    if (policy.artifactNaming === "material" && !materialHash.safeParse(run.material).success)
      throw new Error("invalid-material");
    // Before any runtime or acquisition: a material that already has its record starts nothing.
    if (
      policy.artifactNaming === "material" &&
      existsSync(safePath(run.repo, artifactFor(run.material)))
    )
      throw new Error("existing-material-artifact");
    if (
      !Array.isArray(input.flags) ||
      input.flags.length !== 2 ||
      !input.flags.includes("mode:non-interactive") ||
      !input.flags.includes("depth:lightweight")
    )
      throw new Error("invalid-flags");
    remaining(run, now);
    if (!isAbsolute(input.python)) throw new Error("explicit-python-required");
    run.runtime = command(run, input.python, ["--version"], now).trim();
    if (!run.runtime.startsWith("Python 3.")) throw new Error("python3-required");
    command(run, "git", ["rev-parse", "--show-toplevel"], now);
    await acquire(run, now, manifest, policy);
    const config = safePath(run.repo, CONFIG);
    if (existsSync(config)) {
      const value = z.object({ docs_root: z.string() }).parse(yaml(readBytes(config).toString()));
      if (safePath(run.repo, value.docs_root) !== safePath(run.repo, ROOT))
        throw new Error("conflicting-config");
    } else {
      mkdirSync(join(run.repo, ".compound-engineering"), { recursive: true });
      writeFileSync(config, CONFIG_BYTES, { flag: "wx", mode: 0o600 });
      run.ownedConfig = true;
    }
    mkdirSync(safePath(run.repo, `${ROOT}/solutions`), { recursive: true });
    run.before = snapshot(run, now);
    return { status: "ready" as const, run, ...identity };
  } catch (error) {
    return { ...finishIncomplete(run, error, now), ...identity };
  }
}
function cleanup(run: Run) {
  if (run.ownedConfig) {
    const config = safePath(run.repo, CONFIG);
    if (readBytes(config).toString() !== CONFIG_BYTES) throw new Error("changed-owned-config");
    unlinkSync(config);
    run.ownedConfig = false;
  }
}
function finishIncomplete(run: Run, error: unknown, now: Clock, retain = false) {
  let reason = error instanceof Error ? error.message : "incomplete";
  try {
    if (!retain) cleanup(run);
  } catch {
    reason += "; config-cleanup-pending";
  }
  return {
    status: "incomplete" as const,
    reason,
    run,
    material: run.material,
    component,
    elapsedMs: Math.max(0, now() - run.started),
    laneMs: run.priorMs === null ? null : run.priorMs + Math.max(0, now() - run.started),
    usage: "unknown",
  };
}
export async function finish(
  run: Run,
  result: unknown,
  quota = false,
  now: Clock = Date.now,
  policy: Policy = DEFAULT_POLICY,
) {
  const validators: Record<string, "passed" | "failed"> = {};
  try {
    remaining(run, now);
    if (quota) throw new Error("quota");
    const decision = learningDecision.parse(result);
    const after = snapshot(run, now);
    const artifact = decision.status === "complete" ? decision.artifact : undefined;
    if (artifact && (!artifact.startsWith(`${ROOT}/solutions/`) || !artifact.endsWith(".md")))
      throw new Error("artifact-location");
    if (artifact && policy.artifactNaming === "material" && artifact !== artifactFor(run.material))
      throw new Error("artifact-location");
    storage(run, policy);
    for (const key of new Set([...Object.keys(run.before), ...Object.keys(after)])) {
      if (key !== artifact && run.before[key] !== after[key]) throw new Error("unauthorized-write");
    }
    if (decision.status === "complete") {
      const path = safePath(run.repo, decision.artifact);
      const bytes = readBytes(path);
      const tree = fromMarkdown(bytes.toString(), {
        extensions: [frontmatter(["yaml"])],
        mdastExtensions: [frontmatterFromMarkdown(["yaml"])],
      });
      const head = tree.children[0];
      if (head?.type !== "yaml") throw new Error("missing-frontmatter");
      z.record(z.string(), z.unknown()).parse(yaml(head.value));
      safePath(run.repo, decision.candidate.target);
      if (!permittedTarget(decision.candidate.target, policy.targets))
        throw new Error("protected-target");
      if (
        command(
          run,
          "git",
          ["--literal-pathspecs", "ls-files", "-z", "--", decision.candidate.target],
          now,
        ) !== `${decision.candidate.target}\0`
      )
        throw new Error("untracked-target");
      await acquire(run, now, manifest, policy);
      for (const name of ["validate-doc-claims", "validate-frontmatter"]) {
        try {
          command(
            run,
            run.python,
            [join(run.cache, `skills/ce-compound/scripts/${name}.py`), path],
            now,
          );
          validators[name] = "passed";
        } catch {
          validators[name] = "failed";
          throw new Error(`validator:${name}`);
        }
      }
      remaining(run, now);
      cleanup(run);
      remaining(run, now);
      return {
        ...decision,
        material: run.material,
        component,
        artifactDigest: digest(bytes),
        validators,
        runtime: run.runtime,
        elapsedMs: now() - run.started,
        laneMs: run.priorMs === null ? null : run.priorMs + now() - run.started,
        usage: "unknown",
      };
    }
    cleanup(run);
    remaining(run, now);
    return {
      ...decision,
      material: run.material,
      component,
      validators,
      elapsedMs: now() - run.started,
      laneMs: run.priorMs === null ? null : run.priorMs + now() - run.started,
      usage: "unknown",
    };
  } catch (error) {
    return { ...finishIncomplete(run, error, now, true), validators };
  }
}
export function abort(run: Run, now: Clock = Date.now) {
  return finishIncomplete(run, new Error("aborted"), now);
}
const count = z.number().int().nonnegative();
const identityKeys = ["cwd", "session", "parent_session", "source", "cli_version"] as const;
const identityFields = z.object({
  cwd: z.array(z.string()).max(1000),
  session: z.array(z.string()).max(1000),
  parent_session: z.array(z.string()).max(1000),
  source: z.array(z.unknown()).max(1000),
  cli_version: z.array(z.string()).max(1000),
});
const fullIdentity = identityFields.extend({
  child_context: z.boolean(),
  metadata_missing: z.boolean(),
  invalid: z.boolean(),
});
const streamCoverage = z.object({
  prefix_bytes: z.number().int().positive().max(SOURCE_BYTES),
  prefix_sha256: fingerprint.nullable(),
  appended_bytes: count.nullable(),
  complete_source: z.boolean(),
});
const streamScan = z.object({
  bytes: count,
  passes: count,
  elapsed_ms: z.number().nonnegative().finite(),
  peak_rss_bytes: count,
  index_entries: count.max(400000),
  index_bytes: count.max(48 * 1024 * 1024),
  additional_disk_bytes: z.literal(0),
});
const readerMeta = z.looseObject({
  coverage: streamCoverage.optional(),
  scan: streamScan.optional(),
  full_identity: fullIdentity.optional(),
  platform: z.string().nullable(),
  unsupported: z.boolean(),
  unknown_records: count,
  omitted: count,
  truncated: count,
  identity_conflicts: count,
  unmatched_calls: count,
  unmatched_results: count,
  unknown_results: count,
  parse_errors: count,
  selection: z
    .object({
      mode: z.literal("window"),
      start_record: fingerprint,
      end_record: fingerprint,
      valid: z.boolean(),
      reason: z.string().nullable(),
      total_records: count,
      range_records: count,
      selected_records: count,
      closure_records: count,
      outside_records: count,
      complete_session: z.literal(false),
    })
    .optional(),
  global: z
    .strictObject({
      unsupported: z.boolean(),
      parse_errors: count,
      identity_conflicts: count,
      unknown_records: count,
      unmatched_calls: count,
      unmatched_results: count,
      unknown_links: count,
      selection_errors: count,
      metadata_missing: z.boolean().optional(),
    })
    .optional(),
  tool_observations: z.array(
    z.object({
      call_id: z.string().nullable(),
      native_item_id: z.string().min(1).optional(),
      native_status: z.enum(["completed", "failed"]).optional(),
      name: z.string().nullable(),
      executed_cwd: z.string().nullable(),
      status: z.string(),
      timestamp: z.string().nullable(),
      result_digest: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  ),
});
const readerOutput = z.object({ text: z.string(), meta: readerMeta });
const boundaryOutput = z.object({
  boundaries: z
    .array(
      z.object({
        fingerprint,
        kind: z.string(),
        timestamp: z.string().nullable(),
        native_id: z.string().nullable().optional(),
        role: z.string().nullable().optional(),
      }),
    )
    .max(1000),
  meta: readerMeta,
});
const metadataOutput = z.object({
  sessions: z.array(
    z.looseObject({
      platform: z.string(),
      cwd: z.string().optional(),
      session: z.string().optional(),
      last_ts: z.string().optional(),
      ts: z.string().optional(),
      source: z.unknown().optional(),
      identities: identityFields.optional(),
      cli_version: z.string().optional(),
      parent_session: z.string().nullable(),
      identity_conflicts: count,
      metadata_missing: z.boolean(),
      metadata_limited: z.boolean(),
      parse_errors: count,
    }),
  ),
  meta: z
    .object({
      parse_errors: count,
      coverage: streamCoverage.optional(),
      scan: streamScan.optional(),
    })
    .passthrough(),
});
const readerDirectory = "skills/ce-compound/scripts/session-history";
/** Metadata references stay in the caller's operation; excerpts never enter a store here. */
export async function readLocal(
  input: z.infer<typeof localInputSchema>,
  now: Clock = Date.now,
  policy: Policy = DEFAULT_POLICY,
) {
  const started = input.allowance?.started ?? now();
  const allowance = {
    started,
    priorMs: input.priorMs,
    deadline: input.allowance?.deadline ?? started + 900000 - (input.priorMs ?? 900000),
  };
  const references: z.infer<typeof localReferenceSchema>[] = [];
  const streamed = input.streamed
    ? { ...input.streamed, sources: input.streamed.sources.map((source) => ({ ...source })) }
    : undefined;
  const scans: Array<{
    file: string;
    reader: string;
    coverage: z.infer<typeof streamCoverage>;
    scan: z.infer<typeof streamScan>;
  }> = [];
  const cells: Array<{
    file: string;
    status: string;
    reason: string;
    metadata?: unknown;
    skeleton?: z.infer<typeof readerOutput>;
    errors?: z.infer<typeof readerOutput>;
    boundaries?: z.infer<typeof boundaryOutput>;
    duplicateObservations?: string[];
  }> = [];
  let scope = "unknown";
  const result = (status: "ready" | "skipped" | "incomplete", reason: string) => ({
    status,
    reason,
    allowance,
    component: readerManifest.commit,
    checkedAt: now(),
    elapsedMs: Math.max(0, now() - started),
    laneMs: input.priorMs === null ? null : input.priorMs + Math.max(0, now() - started),
    usage: "unknown",
    coverage: "this-terminal-only",
    scope,
    references,
    cells,
    ...(streamed ? { streamed, scans } : {}),
  });
  try {
    if (input.allowance && input.allowance.priorMs !== input.priorMs)
      throw new Error("invalid-allowance");
    validateAllowance(allowance, now);
    if (
      streamed &&
      (streamed.started < allowance.started ||
        streamed.started > now() ||
        streamed.deadline !== Math.min(streamed.started + STREAM_MS, allowance.deadline) ||
        streamed.deadline <= now())
    )
      throw new Error("invalid-streamed-deadline");
    if (input.boundaryRole && (!streamed || !input.boundariesOnly))
      throw new Error("boundary-filter-requires-streamed-listing");
    if (streamed && !input.boundariesOnly && !input.selections?.length)
      throw new Error("streamed-selection-required");
    if (input.quota) throw new Error("quota");
    const canonical = (value: string) => {
      if (!isAbsolute(value) || realpathSync(value) !== value) throw new Error("noncanonical-path");
      return value;
    };
    const repo = canonical(input.repo);
    const worktrees = input.worktrees.map(canonical);
    if (!worktrees.includes(repo)) throw new Error("repo-not-allowed");
    const roots = input.roots.map(canonical);
    const files = new Set(input.files);
    const snapshots = new Map<string, z.infer<typeof sourceSnapshot>>();
    for (const snapshot of streamed?.sources ?? []) {
      if (!files.has(snapshot.file) || snapshots.has(snapshot.file))
        throw new Error("invalid-source-snapshot");
      snapshots.set(snapshot.file, snapshot);
    }
    const selections = new Map<string, z.infer<typeof selectionSchema>>();
    for (const selection of input.selections ?? []) {
      if (!files.has(selection.file)) throw new Error("selection-outside-files");
      if (selections.has(selection.file)) throw new Error("duplicate-file-selection");
      selections.set(selection.file, selection);
    }
    if (input.boundariesOnly && selections.size) throw new Error("conflicting-selection-mode");
    for (const file of files) {
      if (streamed && !input.boundariesOnly && !selections.has(file))
        throw new Error("streamed-selection-required");
      if (
        !isAbsolute(file) ||
        !roots.some(
          (root) =>
            relative(root, file) &&
            !relative(root, file).startsWith("..") &&
            safePath(root, relative(root, file)) === file,
        )
      )
        throw new Error("outside-history-root");
    }
    const since = Date.parse(input.since);
    const until = Date.parse(input.until);
    if (!(since <= until && until <= now())) throw new Error("invalid-period");
    const run = { repo, cache: input.cache, deadline: streamed?.deadline ?? allowance.deadline };
    // A reader handed its history on stdin learns that the input has ended only from the parent's
    // shutdown of the write side. There are runs in which that signal reaches the child's socket
    // and its blocked read still never returns. So a stdin read first waits STDIN_ANSWER_MS, and
    // one that wait stopped is started once more with the same input. Two stalls in a row are
    // bounded as every command is: by what remains of the allowance.
    const execute = (executable: string, args: string[], source?: Buffer) => {
      const start = (timeout: number) =>
        execFileSync(executable, args, {
          cwd: repo,
          timeout,
          maxBuffer: DOCUMENT_BYTES,
          input: source,
          stdio: [source ? "pipe" : "ignore", "pipe", "pipe"],
        }).toString();
      try {
        const left = remaining(run, now);
        if (!source || left <= STDIN_ANSWER_MS) return start(left);
        try {
          return start(STDIN_ANSWER_MS);
        } catch (error) {
          const stalled = (error as NodeJS.ErrnoException).code === "ETIMEDOUT";
          if (!stalled || !(run.deadline - now() > 0)) throw error;
        }
        return start(remaining(run, now));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        throw new Error(
          code === "ETIMEDOUT"
            ? "reader-timeout"
            : code === "ENOBUFS"
              ? "reader-output-too-large"
              : "reader-process-failed",
        );
      }
    };
    if (!isAbsolute(input.python) || !isAbsolute(input.bash))
      throw new Error("explicit-runtime-required");
    const python = execute(input.python, ["--version"]).trim();
    const bash = execute(input.bash, ["--version"]).split("\n")[0];
    if (!python.startsWith("Python 3.") || !bash?.includes("bash"))
      throw new Error("reader-runtime");
    // BSD find has no portable version flag; executing its ordinary predicate verifies the prerequisite.
    execute("find", [repo, "-maxdepth", "0", "-type", "d"]);
    await acquire(run, now, readerManifest, policy);
    scope = digest(
      JSON.stringify({
        repo,
        worktrees,
        roots,
        files: [...files],
        selections: [...selections.values()],
        boundariesOnly: input.boundariesOnly ?? false,
        boundaryRole: input.boundaryRole,
        streamed: !!streamed,
        period: streamed ? [input.since, input.until] : undefined,
        sessions: input.sessions,
        platform: input.platform,
        target: input.target,
        component: readerManifest.commit,
      }),
    );
    if (input.previous && input.previous.scope !== scope) throw new Error("changed-local-scope");
    const paths = new Set<string>();
    for (const root of roots) {
      const output = execute(input.bash, [
        safePath(run.cache, `${readerDirectory}/discover-sessions.sh`),
        basename(repo),
        String(Math.max(1, Math.ceil((now() - since) / 86400000))),
        "--platform",
        input.platform,
        "--session-root",
        root,
      ]);
      for (const file of output.split("\n").filter(Boolean)) {
        if (!files.has(file)) continue;
        canonical(file);
        if (
          !roots.some(
            (base) =>
              relative(base, file) &&
              !relative(base, file).startsWith("..") &&
              safePath(base, relative(base, file)) === file,
          )
        )
          throw new Error("outside-history-root");
        paths.add(file);
        if (paths.size > 1000) throw new Error("too-many-history-files");
      }
    }
    for (const file of files) {
      if (!paths.has(file))
        cells.push({ file, status: "incomplete", reason: "requested-file-unavailable" });
    }
    let bytes = 0;
    let sourceBytes = 0;
    const observedSessions = new Set<string>();
    for (const file of paths) {
      remaining(run, now);
      const stat = lstatSync(file);
      const snapshot = snapshots.get(file);
      const prefixBytes = snapshot?.bytes ?? stat.size;
      if (
        !stat.isFile() ||
        prefixBytes > (streamed ? SOURCE_BYTES : DOCUMENT_BYTES) ||
        prefixBytes > stat.size
      ) {
        cells.push({ file, status: "incomplete", reason: "oversized-or-invalid-file" });
        continue;
      }
      if (streamed) {
        sourceBytes += prefixBytes;
        if (sourceBytes > SOURCE_BYTES) throw new Error("streamed-source-total-too-large");
      }
      const fileArgs = [
        "--file-input",
        file,
        "--prefix-bytes",
        String(prefixBytes),
        "--deadline-ms",
        String(run.deadline),
      ];
      const source = metadataOutput.parse(
        JSON.parse(
          execute(input.python, [
            safePath(run.cache, `${readerDirectory}/extract-metadata.py`),
            "--json",
            ...(streamed ? fileArgs : ["--max-bytes", String(DOCUMENT_BYTES), file]),
          ]),
        ),
      );
      const observeScan = (
        reader: string,
        value: { coverage?: z.infer<typeof streamCoverage>; scan?: z.infer<typeof streamScan> },
      ) => {
        if (!streamed) return;
        const coverage = streamCoverage.parse(value.coverage);
        const scan = streamScan.parse(value.scan);
        scans.push({ file, reader, coverage, scan });
        const expected = snapshots.get(file);
        if (
          !coverage.prefix_sha256 ||
          coverage.appended_bytes === null ||
          coverage.prefix_bytes !== prefixBytes ||
          (expected && coverage.prefix_sha256 !== expected.sha256) ||
          coverage.complete_source !== (coverage.appended_bytes === 0)
        )
          throw new Error("streamed-source-mismatch");
      };
      observeScan("metadata", source.meta);
      if (streamed && !snapshot) {
        const coverage = streamCoverage.parse(source.meta.coverage);
        if (!coverage.prefix_sha256) throw new Error("unverified-source-prefix");
        const observed = { file, bytes: coverage.prefix_bytes, sha256: coverage.prefix_sha256 };
        snapshots.set(file, observed);
        streamed.sources.push(observed);
      }
      const meta = source.sessions[0];
      if (
        meta?.session &&
        meta.cwd &&
        input.sessions.includes(meta.session) &&
        worktrees.includes(meta.cwd)
      )
        observedSessions.add(meta.session);
      if (
        source.sessions.length !== 1 ||
        !meta ||
        source.meta.parse_errors ||
        meta.parse_errors ||
        meta.metadata_missing ||
        meta.identity_conflicts ||
        !meta.cwd ||
        !meta.session
      ) {
        cells.push({ file, status: "incomplete", reason: "missing-or-conflicting-metadata" });
        continue;
      }
      // Do not return foreign metadata or read a foreign session's content.
      if (!worktrees.includes(meta.cwd) || !input.sessions.includes(meta.session)) continue;
      const last = Date.parse(meta.last_ts || meta.ts || "");
      if (!Number.isFinite(last)) {
        cells.push({ file, status: "incomplete", reason: "unknown-period" });
        continue;
      }
      const first = Date.parse(meta.ts || "");
      if (streamed && !Number.isFinite(first)) {
        cells.push({ file, status: "incomplete", reason: "unknown-period" });
        continue;
      }
      if (streamed ? last < since || first > until : last < since || last > until) continue;
      if (meta.platform !== input.platform) {
        cells.push({ file, status: "incomplete", reason: "unsupported-format" });
        continue;
      }
      const revision = digest(
        JSON.stringify({
          stat: streamed ? snapshots.get(file) : [stat.size, stat.mtimeMs],
          meta,
        }),
      );
      const held = input.previous?.references.find((ref) => ref.file === file);
      const previous = held?.revision === revision ? held : undefined;
      const ref = {
        file,
        revision,
        checkedAt: now(),
        material: held?.material ?? null,
        status: previous?.status ?? ("pending" as const),
      };
      references.push(ref);
      if (previous) {
        cells.push({
          file,
          status: previous.status === "assessed" ? "skipped" : "incomplete",
          reason: previous.status === "assessed" ? "unchanged-result" : "retained-pending",
        });
        continue;
      }
      let content: Buffer | undefined;
      if (!streamed) {
        bytes += stat.size;
        if (bytes > DOCUMENT_BYTES) throw new Error("history-input-too-large");
        content = readBytes(file, stat.size);
        const afterRead = lstatSync(file);
        if (
          afterRead.size !== stat.size ||
          afterRead.mtimeMs !== stat.mtimeMs ||
          afterRead.ino !== stat.ino
        )
          throw new Error("history-changed-during-read");
      }
      const verifiedPrefix = snapshots.get(file);
      if (streamed && !verifiedPrefix) throw new Error("unverified-source-prefix");
      const streamedArgs =
        streamed && verifiedPrefix
          ? [
              ...fileArgs,
              "--prefix-sha256",
              verifiedPrefix.sha256,
              "--since",
              input.since,
              "--until",
              input.until,
            ]
          : [];
      if (input.boundariesOnly) {
        const boundaries = boundaryOutput.parse(
          JSON.parse(
            execute(
              input.python,
              [
                safePath(run.cache, `${readerDirectory}/extract-skeleton.py`),
                "--boundaries-json",
                ...streamedArgs,
                ...(input.boundaryRole ? ["--boundary-role", input.boundaryRole] : []),
              ],
              content,
            ),
          ),
        );
        observeScan("boundaries", boundaries.meta);
        cells.push({ file, status: "incomplete", reason: "selection-required", boundaries });
        continue;
      }
      const selection = selections.get(file);
      const selectorArgs = selection
        ? ["--start-record", selection.start, "--end-record", selection.end]
        : [];
      const read = (name: string) =>
        readerOutput.parse(
          JSON.parse(
            execute(
              input.python,
              [
                safePath(run.cache, `${readerDirectory}/${name}.py`),
                "--json",
                ...streamedArgs,
                ...selectorArgs,
              ],
              content,
            ),
          ),
        );
      const skeleton = read("extract-skeleton");
      observeScan("skeleton", skeleton.meta);
      const errors = read("extract-errors");
      observeScan("errors", errors.meta);
      const reasons: string[] = [];
      for (const output of [skeleton, errors]) {
        const identity = output.meta.full_identity;
        if (!identity || !meta.identities) reasons.push("full-identity-unconfirmed");
        else {
          if (
            identity.invalid ||
            identity.metadata_missing ||
            identity.cwd.length !== 1 ||
            identity.cwd[0] !== meta.cwd ||
            identity.session.length !== 1 ||
            identity.session[0] !== meta.session
          )
            reasons.push("invalid-full-identity");
          if (identityKeys.some((key) => !isDeepStrictEqual(identity[key], meta.identities?.[key])))
            reasons.push("sample-full-identity-mismatch");
          if (identity.child_context || identity.parent_session.length)
            reasons.push("parent-child-causality-pending");
        }
        if (
          selection &&
          (!output.meta.global ||
            !output.meta.selection?.valid ||
            output.meta.selection.start_record !== selection.start ||
            output.meta.selection.end_record !== selection.end)
        )
          reasons.push("selection-unconfirmed");
        if (!selection && output.meta.selection) reasons.push("unexpected-selection");
        if (output.meta.global && Object.values(output.meta.global).some(Boolean))
          reasons.push("global-incomplete");
        if (output.meta.platform !== input.platform || output.meta.unsupported)
          reasons.push("unsupported-format");
        for (const key of [
          "unknown_records",
          "omitted",
          "truncated",
          "identity_conflicts",
          "unmatched_calls",
          "unmatched_results",
          "unknown_results",
          "parse_errors",
        ] as const)
          if (output.meta[key]) reasons.push(key);
        for (const observation of output.meta.tool_observations)
          if (!observation.executed_cwd || !worktrees.includes(observation.executed_cwd))
            reasons.push("unknown-executed-worktree");
      }
      if (meta.parent_session) reasons.push("parent-child-causality-pending");
      cells.push({
        file,
        status: reasons.length ? "incomplete" : "ready",
        reason: [...new Set(reasons)].join(",") || "supported-observations",
        metadata: { ...meta, python, bash },
        skeleton,
        errors,
      });
    }
    for (const session of input.sessions) {
      if (!observedSessions.has(session))
        cells.push({
          file: "",
          status: "incomplete",
          reason: "requested-session-unavailable",
          metadata: { session },
        });
    }
    for (const reference of input.previous?.references ?? []) {
      if (references.some((item) => item.file === reference.file)) continue;
      references.push(reference);
      if (reference.status === "pending")
        cells.push({
          file: reference.file,
          status: "incomplete",
          reason: "previous-reference-unavailable",
        });
    }
    if (references.length > 1000) throw new Error("too-many-history-references");
    for (const cell of cells) {
      const metadata = cell.metadata as
        | z.infer<typeof metadataOutput>["sessions"][number]
        | undefined;
      if (!metadata?.parent_session || !cell.skeleton) continue;
      const parent = cells.find(
        (item) => (item.metadata as typeof metadata)?.session === metadata.parent_session,
      );
      const identity = (observation: z.infer<typeof readerMeta>["tool_observations"][number]) =>
        observation.call_id &&
        observation.timestamp &&
        observation.executed_cwd &&
        worktrees.includes(observation.executed_cwd)
          ? digest(JSON.stringify(observation))
          : null;
      const parentKeys = new Set(
        parent?.skeleton?.meta.tool_observations.map(identity).filter(Boolean),
      );
      cell.duplicateObservations = cell.skeleton.meta.tool_observations
        .map(identity)
        .filter((key): key is string => key !== null && parentKeys.has(key));
      // A proven duplicate tool result still does not establish a correction's repair causality.
    }
    remaining(run, now);
    if (cells.some((cell) => cell.status === "incomplete"))
      return result("incomplete", "local-evidence-pending");
    return result(
      cells.some((cell) => cell.status === "ready") ? "ready" : "skipped",
      "local-read-complete",
    );
  } catch (error) {
    // Exceptions from processes or shape validation can contain private input. Return only controlled reasons.
    const reason =
      error instanceof z.ZodError
        ? "invalid-reader-output"
        : error instanceof SyntaxError
          ? "invalid-reader-json"
          : error instanceof Error
            ? error.message
            : "local-read-failed";
    return result("incomplete", reason);
  }
}
/** One request in, one result out; a request of no known shape starts nothing. */
export async function cli(source: string, policy: Policy = DEFAULT_POLICY) {
  let request: z.infer<typeof requestSchema>;
  try {
    request = requestSchema.parse(JSON.parse(source));
  } catch {
    return { status: "incomplete", reason: "invalid-request" };
  }
  switch (request.action) {
    case "local-read":
      return readLocal(request.input, Date.now, policy);
    case "prepare":
      return prepare(request.input, Date.now, policy);
    case "finish":
      return finish(request.run, request.result, request.quota, Date.now, policy);
    case "abort":
      return abort(request.run);
    case "retire":
      return retire(request.repo, request.receipt);
    case "release-cache":
      return releaseCache(request.cache, request.joined, request.references);
  }
}
/** A refusal's own word (`foreign-cache-entry`); a message with a path or a parser's text is not one. */
const controlled = (error: unknown) =>
  error instanceof Error && /^[a-z][a-z0-9-]{0,63}$/.test(error.message)
    ? error.message
    : "maintenance-failed";
/**
 * The command's body: standard input holds one request, standard output one
 * line. A caller that holds its policy per repository passes a function of the
 * request's text; its refusal, like the helper's own, reaches the line by word.
 */
export async function main(
  policy: Policy | ((source: string) => Promise<Policy>) = DEFAULT_POLICY,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > DOCUMENT_BYTES) break;
    chunks.push(Buffer.from(chunk));
  }
  const answer = async () => {
    const source = Buffer.concat(chunks).toString();
    return cli(source, typeof policy === "function" ? await policy(source) : policy);
  };
  const result =
    size > DOCUMENT_BYTES
      ? { status: "incomplete", reason: "request-too-large" }
      : await answer().catch((error) => ({ status: "incomplete", reason: controlled(error) }));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status === "incomplete") process.exitCode = 1;
}
