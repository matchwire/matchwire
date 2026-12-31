import type { ExecFileSyncOptions } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cli, digest, prepare, readLocal } from "../harness-learning-core.ts";
import manifest from "../harness-learning-readers.json";

/**
 * Every child the read starts, in order. A start goes to the real process unless `refuse`
 * returns the error that start is to end with.
 */
const children = vi.hoisted(() => ({
  starts: [] as { file: string; args: string[]; options: ExecFileSyncOptions }[],
  refuse: undefined as
    | ((start: { args: string[]; options: ExecFileSyncOptions }) => Error | undefined)
    | undefined,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFileSync: (file: string, args: string[], options: ExecFileSyncOptions) => {
      children.starts.push({ file, args, options });
      const error = children.refuse?.({ args, options });
      if (error) throw error;
      return real.execFileSync(file, args, options);
    },
  };
});
/** The starts that handed the child stdin, as [reader, timeout]. */
const stdinStarts = () =>
  children.starts
    .filter((start) => start.options.input !== undefined)
    .map((start) => [
      start.args
        .find((arg) => arg.endsWith(".py"))
        ?.split("/")
        .at(-1),
      start.options.timeout,
    ]);
const timedOut = () => Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" });
const roots: string[] = [];
const original = { ...manifest.files };
const directory = "skills/ce-compound/scripts/session-history";
const instant = 1_700_000_000_000;
const now = () => instant;
// The pinned readers consume all of stdin before they answer. A fake that answers first lets the
// parent's write land on a closed pipe (EPIPE), which the read reports as `reader-process-failed`.
const output = (value: unknown) =>
  `import sys\nsys.stdin.buffer.read()\nprint(${JSON.stringify(JSON.stringify(value))})\n`;
/** What a `ready` expectation compares, so a red names the reasons the read ended on. */
const outcome = (result: Awaited<ReturnType<typeof readLocal>>) => ({
  status: result.status,
  reason: result.reason,
  cells: result.cells.map((cell) => cell.reason),
});
const settled = {
  status: "ready",
  reason: "local-read-complete",
  cells: ["supported-observations"],
};
const diagnostic = (extra = {}) => ({
  platform: "codex",
  unsupported: false,
  unknown_records: 0,
  omitted: 0,
  truncated: 0,
  identity_conflicts: 0,
  unmatched_calls: 0,
  unmatched_results: 0,
  unknown_results: 0,
  parse_errors: 0,
  tool_observations: [],
  ...extra,
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "local-learning-")));
  roots.push(root);
  const repo = join(root, "repo");
  const histories = join(root, "history");
  mkdirSync(repo);
  mkdirSync(histories);
  const file = join(histories, "session.jsonl");
  writeFileSync(file, "private input passed only to the external readers\n");
  const input = {
    repo,
    cache: join(root, "cache"),
    python: "/usr/bin/python3",
    bash: "/bin/bash",
    roots: [histories],
    files: [file],
    worktrees: [repo],
    sessions: ["session"],
    platform: "codex" as const,
    target: "https://github.com/example/app/issues/1",
    since: new Date(instant - 86400000).toISOString(),
    until: new Date(instant).toISOString(),
    priorMs: 0,
  };
  const metadata = {
    identities: {
      cwd: [repo],
      session: ["session"],
      parent_session: [],
      source: ["synthetic"],
      cli_version: ["fixture"],
    },
    platform: "codex",
    cwd: repo,
    session: "session",
    ts: input.until,
    last_ts: input.until,
    parent_session: null,
    cli_version: "fixture",
    source: "synthetic",
    identity_conflicts: 0,
    metadata_missing: false,
    metadata_limited: true,
    parse_errors: 0,
  };
  return { root, repo, histories, file, input, metadata };
}
function census(f: ReturnType<typeof fixture>) {
  return {
    ...f.metadata.identities,
    child_context: false,
    metadata_missing: false,
    invalid: false,
  };
}
function withCensus(f: ReturnType<typeof fixture>, value: unknown) {
  const result = value as { meta?: Record<string, unknown> };
  return result?.meta ? { ...result, meta: { full_identity: census(f), ...result.meta } } : value;
}
function bundle(
  f: ReturnType<typeof fixture>,
  options: {
    metadata?: unknown;
    metadataCode?: string;
    skeleton?: unknown;
    errors?: unknown;
    discover?: string;
    skeletonCode?: string;
    errorsCode?: string;
  } = {},
) {
  const bodies: Record<string, string> = {
    LICENSE: "Synthetic MIT fixture\n",
    [`${directory}/discover-sessions.sh`]: options.discover ?? `printf '%s\\n' '${f.file}'\n`,
    [`${directory}/extract-metadata.py`]:
      options.metadataCode ??
      output(options.metadata ?? { sessions: [f.metadata], meta: { parse_errors: 0 } }),
    [`${directory}/extract-skeleton.py`]:
      options.skeletonCode ??
      output(
        withCensus(f, options.skeleton ?? { text: "synthetic correction", meta: diagnostic() }),
      ),
    [`${directory}/extract-errors.py`]:
      options.errorsCode ??
      output(withCensus(f, options.errors ?? { text: "", meta: diagnostic() })),
  };
  for (const [path, body] of Object.entries(bodies))
    manifest.files[path as keyof typeof manifest.files] = digest(body);
  const fetch = vi.fn(async (url: string) => {
    const path = url.split(`${manifest.commit}/`)[1]!;
    return new Response(bodies[path]);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => {
  children.starts.length = 0;
  children.refuse = undefined;
  Object.assign(manifest.files, original);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("scoped external history invocation", () => {
  it("holds an explicitly requested session that discovery did not observe", async () => {
    const f = fixture();
    bundle(f, { discover: "" });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      cells: [
        { reason: "requested-file-unavailable" },
        { reason: "requested-session-unavailable", metadata: { session: "session" } },
      ],
    });
  });
  it("intersects trusted files before inspecting unlisted oversized or malformed histories", async () => {
    const f = fixture();
    const large = join(f.histories, "large.jsonl");
    const malformed = join(f.histories, "malformed.jsonl");
    writeFileSync(large, "x".repeat(8 * 1024 * 1024 + 1));
    writeFileSync(malformed, "invalid history");
    bundle(f, {
      discover: `printf '%s\\n' '${large}' '${malformed}' '${f.file}'\n`,
      metadataCode: `import sys\nassert sys.argv[-1] == ${JSON.stringify(f.file)}\n${output({ sessions: [f.metadata], meta: { parse_errors: 0 } })}`,
    });
    const result = await readLocal(f.input, now);
    expect(outcome(result)).toEqual(settled);
    expect(result.cells).toHaveLength(1);
    expect(result.references.map((item) => item.file)).toEqual([f.file]);
  });
  it("reads a selected history larger than a pipe holds", async () => {
    const f = fixture();
    writeFileSync(f.file, "x".repeat(1024 * 1024));
    bundle(f);
    expect(outcome(await readLocal(f.input, now))).toEqual(settled);
  });
  // The read assumes a reader consumes all of stdin: one that answers a history larger than a
  // pipe holds without reading it is a failed process, even when it exits 0 with a valid answer.
  it("holds a reader that answers without consuming its input", async () => {
    const f = fixture();
    writeFileSync(f.file, "x".repeat(1024 * 1024));
    const answer = withCensus(f, { text: "synthetic correction", meta: diagnostic() });
    bundle(f, { skeletonCode: `print(${JSON.stringify(JSON.stringify(answer))})\n` });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      reason: "reader-process-failed",
    });
  });
  it("holds a selected absent file even when another requested session is readable", async () => {
    const f = fixture();
    bundle(f);
    const absent = join(f.histories, "absent.jsonl");
    const result = await readLocal({ ...f.input, files: [f.file, absent] }, now);
    expect(result.status).toBe("incomplete");
    expect(result.cells).toContainEqual({
      file: absent,
      status: "incomplete",
      reason: "requested-file-unavailable",
    });
  });
  it("rejects a selected path outside the trusted root before acquisition", async () => {
    const f = fixture();
    const fetch = bundle(f);
    expect(
      await readLocal({ ...f.input, files: [join(f.root, "foreign.jsonl")] }, now),
    ).toMatchObject({
      status: "incomplete",
      reason: "outside-history-root",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("holds malformed metadata of the selected file", async () => {
    const f = fixture();
    bundle(f, { metadataCode: "print('invalid metadata')\n" });
    expect((await readLocal(f.input, now)).status).toBe("incomplete");
  });
  it("rejects an explicitly selected symlink", async () => {
    const f = fixture();
    bundle(f);
    const alias = join(f.histories, "alias.jsonl");
    symlinkSync(f.file, alias);
    expect(await readLocal({ ...f.input, files: [alias] }, now)).toMatchObject({
      status: "incomplete",
      reason: "unsafe-symlink",
    });
  });
  it("holds a selected file changed between metadata and content", async () => {
    const f = fixture();
    bundle(f, {
      metadataCode: `with open(${JSON.stringify(f.file)}, 'w') as source: source.write('changed')\n${output({ sessions: [f.metadata], meta: { parse_errors: 0 } })}`,
    });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      reason: "history-changed-during-read",
    });
  });
  it("acquires exactly the optional five-file closure, then reads supported zero without claiming a repair", async () => {
    const f = fixture();
    const fetch = bundle(f);
    const result = await readLocal(f.input, now);
    expect(result).toMatchObject({
      status: "ready",
      coverage: "this-terminal-only",
      usage: "unknown",
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(result.cells[0]).toMatchObject({ status: "ready", reason: "supported-observations" });
    expect(result.references[0]).toMatchObject({
      status: "pending",
      material: null,
      checkedAt: instant,
    });
  });
  it.each(["coverage", "devices"])(
    "refuses the same request carrying a %s claim beyond this terminal, before any acquisition",
    async (claim) => {
      const f = fixture();
      const request = (input: unknown) => cli(JSON.stringify({ action: "local-read", input }));
      expect(
        await request({
          ...f.input,
          ...(claim === "coverage"
            ? { coverage: "all-devices" }
            : { devices: ["another-terminal"] }),
        }),
      ).toEqual({ status: "incomplete", reason: "invalid-request" });
      expect(existsSync(f.input.cache)).toBe(false);
      // The same request without the claim passes the boundary and is held later, with the only coverage it can state.
      expect(await request({ ...f.input, priorMs: null })).toMatchObject({
        status: "incomplete",
        reason: "unknown-prior-time",
        coverage: "this-terminal-only",
      });
      expect(existsSync(f.input.cache)).toBe(false);
    },
  );
  it.each(["lookalike", "parent", "child", "unknown", "other-session"])(
    "never reads content for %s metadata",
    async (kind) => {
      const f = fixture();
      const metadata = {
        ...f.metadata,
        cwd:
          kind === "lookalike"
            ? `${f.repo}-other`
            : kind === "parent"
              ? f.root
              : kind === "child"
                ? join(f.repo, "unlisted")
                : kind === "unknown"
                  ? ""
                  : f.repo,
        session: kind === "other-session" ? "foreign" : "session",
      };
      bundle(f, {
        metadata: { sessions: [metadata], meta: { parse_errors: 0 } },
        skeletonCode: "raise RuntimeError('content must not be read')\n",
      });
      const result = await readLocal(f.input, now);
      expect(result.status).toBe("incomplete");
      expect(result.cells.every((cell) => !cell.skeleton)).toBe(true);
    },
  );
  it.each([
    "parse_errors",
    "unknown_records",
    "omitted",
    "truncated",
    "identity_conflicts",
    "unmatched_calls",
    "unmatched_results",
    "unknown_results",
  ])("holds exit-zero %s", async (key) => {
    const f = fixture();
    bundle(f, { skeleton: { text: "", meta: diagnostic({ [key]: 1 }) } });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      cells: [{ reason: key }],
    });
  });
  it("holds unknown formats and unknown executed cwd instead of substituting the session cwd", async () => {
    const f = fixture();
    bundle(f, {
      errors: {
        text: "",
        meta: diagnostic({
          unsupported: true,
          tool_observations: [
            {
              call_id: "call",
              name: "exec",
              executed_cwd: null,
              status: "failed",
              timestamp: f.input.until,
              result_digest: digest("failure"),
            },
          ],
        }),
      },
    });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      cells: [{ reason: "unsupported-format,unknown-executed-worktree" }],
    });
  });
  it("retains native item identity without inventing an outer call or execution cwd", async () => {
    const f = fixture();
    const observation = {
      call_id: null,
      native_item_id: "native-item",
      native_status: "failed",
      name: "native-execution",
      executed_cwd: null,
      status: "error",
      timestamp: f.input.until,
      result_digest: digest("native failure"),
    };
    bundle(f, {
      skeleton: { text: "native failure", meta: diagnostic({ tool_observations: [observation] }) },
    });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      cells: [
        {
          reason: "unknown-executed-worktree",
          skeleton: { meta: { tool_observations: [observation] } },
        },
      ],
    });
  });
  it.each([
    "identical",
    "another-worktree",
    "unknown-worktree",
    "both-unknown-worktree",
    "both-unlisted-worktree",
    "another-call",
    "both-without-call",
    "another-result",
    "another-instant",
    "both-without-instant",
    "unrelated-parent",
  ] as const)(
    "collapses only a proven identical parent/child event and holds the child (%s)",
    async (kind) => {
      const f = fixture();
      const other = join(f.root, "other");
      mkdirSync(other);
      const child = join(f.histories, "child.jsonl");
      writeFileSync(child, "child history passed only to the external readers\n");
      const event = {
        call_id: "call",
        name: "exec",
        executed_cwd: f.repo,
        status: "failed",
        timestamp: f.input.until,
        result_digest: digest("the same failure"),
      };
      const unknown = kind === "unknown-worktree" || kind === "both-unknown-worktree";
      const unlisted = kind === "both-unlisted-worktree";
      // What both sides share in the "both-*" kinds: equal, yet no proof of where or what ran.
      const shared = {
        ...event,
        executed_cwd:
          kind === "both-unknown-worktree" ? null : unlisted ? join(f.root, "unlisted") : f.repo,
        call_id: kind === "both-without-call" ? null : "call",
        timestamp: kind === "both-without-instant" ? null : f.input.until,
      };
      const parentEvent = shared;
      const childEvent = {
        ...shared,
        executed_cwd:
          kind === "unknown-worktree"
            ? null
            : kind === "another-worktree"
              ? other
              : shared.executed_cwd,
        call_id: kind === "another-call" ? "another-call" : shared.call_id,
        result_digest: digest(kind === "another-result" ? "another failure" : "the same failure"),
        timestamp: kind === "another-instant" ? f.input.since : shared.timestamp,
      };
      const named = kind === "unrelated-parent" ? "elsewhere" : "session";
      const childMetadata = {
        ...f.metadata,
        session: "child",
        parent_session: named,
        identities: { ...f.metadata.identities, session: ["child"], parent_session: [named] },
      };
      const reader = (text: string) => {
        const cell = (identities: unknown, observation: unknown) => ({
          text,
          meta: {
            ...diagnostic({ tool_observations: [observation] }),
            full_identity: {
              ...(identities as object),
              child_context: false,
              metadata_missing: false,
              invalid: false,
            },
          },
        });
        return `import sys\nprint(${JSON.stringify(JSON.stringify(cell(childMetadata.identities, childEvent)))} if sys.stdin.read().startswith("child") else ${JSON.stringify(JSON.stringify(cell(f.metadata.identities, parentEvent)))})\n`;
      };
      bundle(f, {
        discover: `printf '%s\\n' '${f.file}' '${child}'\n`,
        metadataCode: `import sys\nprint(${JSON.stringify(JSON.stringify({ sessions: [childMetadata], meta: { parse_errors: 0 } }))} if sys.argv[-1] == ${JSON.stringify(child)} else ${JSON.stringify(JSON.stringify({ sessions: [f.metadata], meta: { parse_errors: 0 } }))})\n`,
        skeletonCode: reader("synthetic failure"),
        errorsCode: reader(""),
      });
      const result = await readLocal(
        {
          ...f.input,
          files: [f.file, child],
          sessions: ["session", "child"],
          worktrees: [f.repo, other],
        },
        now,
      );
      // The child never becomes a second admitted finding, whatever its event proves.
      expect(result).toMatchObject({ status: "incomplete", reason: "local-evidence-pending" });
      expect(result.references.map(({ status, material }) => [status, material])).toEqual([
        ["pending", null],
        ["pending", null],
      ]);
      const [parentCell, childCell] = result.cells;
      expect(parentCell).toMatchObject({
        file: f.file,
        status: kind === "both-unknown-worktree" || unlisted ? "incomplete" : "ready",
      });
      expect(parentCell?.duplicateObservations).toBeUndefined();
      expect(childCell).toMatchObject({ file: child, status: "incomplete" });
      expect(childCell?.reason.split(",")).toContain("parent-child-causality-pending");
      expect(childCell?.reason.split(",").includes("unknown-executed-worktree")).toBe(
        unknown || unlisted,
      );
      // Call ID, instant, a known executed worktree, the result and the named parent all have to agree.
      expect(childCell?.duplicateObservations).toHaveLength(kind === "identical" ? 1 : 0);
    },
  );
  it("retains incomplete metadata and rejects path aliases before content", async () => {
    const f = fixture();
    bundle(f, {
      metadata: { sessions: [{ ...f.metadata, identity_conflicts: 1 }], meta: { parse_errors: 0 } },
    });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      cells: [{ reason: "missing-or-conflicting-metadata" }],
    });
    const alias = join(f.root, "alias");
    symlinkSync(f.histories, alias);
    expect(await readLocal({ ...f.input, roots: [alias] }, now)).toMatchObject({
      status: "incomplete",
      reason: "noncanonical-path",
    });
  });
  it("bounds input before launching a whole-buffer reader", async () => {
    const f = fixture();
    bundle(f, { skeletonCode: "raise RuntimeError('must not read')\n" });
    writeFileSync(f.file, "x".repeat(8 * 1024 * 1024 + 1));
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      cells: [{ reason: "oversized-or-invalid-file" }, { reason: "requested-session-unavailable" }],
    });
  });
  it("rejects mutated cached bytes before discovery", async () => {
    const f = fixture();
    bundle(f);
    expect(outcome(await readLocal(f.input, now))).toEqual(settled);
    writeFileSync(join(f.input.cache, directory, "discover-sessions.sh"), "exit 0\n");
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      reason: "component-digest",
    });
  });
  it("retains metadata references and never replays unchanged pending or assessed results", async () => {
    const f = fixture();
    bundle(f);
    const initial = await readLocal(f.input, now);
    const previous = JSON.parse(
      JSON.stringify({ scope: initial.scope, references: initial.references }),
    );
    expect(await readLocal({ ...f.input, previous }, now)).toMatchObject({
      status: "incomplete",
      cells: [{ reason: "retained-pending" }],
    });
    previous.references[0].status = "assessed";
    previous.references[0].material = digest("shared daily/immediate/local material");
    const repeated = await readLocal({ ...f.input, previous }, now);
    expect(repeated).toMatchObject({ status: "skipped", cells: [{ reason: "unchanged-result" }] });
    expect(repeated.references[0]?.material).toBe(previous.references[0].material);
    expect(repeated.cells[0]?.skeleton).toBeUndefined();
    writeFileSync(f.file, "changed metadata need not be a new semantic incident\n");
    const changed = await readLocal({ ...f.input, previous }, now);
    expect(changed.references[0]).toMatchObject({
      status: "pending",
      material: previous.references[0].material,
    });
    expect(changed.cells[0]?.skeleton).toBeDefined();
  });
  it("does not reuse observations under another target", async () => {
    const f = fixture();
    bundle(f);
    const initial = await readLocal(f.input, now);
    expect(
      await readLocal({ ...f.input, target: "another-target", previous: initial }, now),
    ).toMatchObject({ status: "incomplete", reason: "changed-local-scope" });
  });
});

describe("explicit evidence windows", () => {
  const start = digest("native start record");
  const end = digest("native end record");
  const selected = () => ({
    ...diagnostic(),
    selection: {
      mode: "window",
      start_record: start,
      end_record: end,
      valid: true,
      reason: null,
      total_records: 10,
      range_records: 2,
      selected_records: 3,
      closure_records: 1,
      outside_records: 7,
      complete_session: false,
    },
    global: {
      unsupported: false,
      parse_errors: 0,
      identity_conflicts: 0,
      unknown_records: 0,
      unmatched_calls: 0,
      unmatched_results: 0,
      unknown_links: 0,
      selection_errors: 0,
    },
    outside: { truncated: 8, omitted: 2 },
  });
  it.each(["cwd", "session", "parent_session", "source", "cli_version"] as const)(
    "compares all full-file %s observations against sampled identities in both modes",
    async (key) => {
      for (const window of [false, true]) {
        for (const reader of ["skeleton", "errors"] as const) {
          const f = fixture();
          const normal = window ? selected() : diagnostic();
          const full = { ...census(f), [key]: ["late-synthetic-identity"] };
          bundle(f, {
            skeleton: { text: "synthetic", meta: normal },
            errors: { text: "", meta: normal },
            [reader]: { text: "synthetic", meta: { ...normal, full_identity: full } },
          });
          const result = await readLocal(
            { ...f.input, ...(window ? { selections: [{ file: f.file, start, end }] } : {}) },
            now,
          );
          expect(result.status).toBe("incomplete");
          expect(result.cells[0]?.reason).toContain("sample-full-identity-mismatch");
        }
      }
    },
  );
  it.each(["missing", "invalid", "metadata_missing", "child_context"] as const)(
    "holds %s full identity",
    async (kind) => {
      const f = fixture();
      const full = kind === "missing" ? undefined : { ...census(f), [kind]: true };
      bundle(f, {
        skeleton: { text: "synthetic", meta: { ...diagnostic(), full_identity: full } },
      });
      const result = await readLocal(f.input, now);
      expect(result.status).toBe("incomplete");
      expect(result.cells[0]?.reason).toContain(
        kind === "missing"
          ? "full-identity-unconfirmed"
          : kind === "child_context"
            ? "parent-child-causality-pending"
            : "invalid-full-identity",
      );
    },
  );
  it.each(["cwd", "session"] as const)(
    "binds the full %s identity to the admitted primary metadata",
    async (key) => {
      const f = fixture();
      f.metadata.identities[key] = ["synthetic-wrong-primary"];
      bundle(f);
      const result = await readLocal(f.input, now);
      expect(result.status).toBe("incomplete");
      expect(result.cells[0]?.reason).toContain("invalid-full-identity");
    },
  );
  it("permits a native format that provides no source in either observation", async () => {
    const f = fixture();
    f.metadata.identities.source = [];
    bundle(f, {
      metadata: { sessions: [{ ...f.metadata, source: null }], meta: { parse_errors: 0 } },
    });
    expect(outcome(await readLocal(f.input, now))).toEqual(settled);
  });
  it("forwards identical explicit boundaries to both readers and preserves outside diagnostics", async () => {
    const f = fixture();
    const code = `import sys\nassert sys.argv[1:] == ['--json', '--start-record', '${start}', '--end-record', '${end}']\n${output(withCensus(f, { text: "selected evidence only", meta: selected() }))}`;
    bundle(f, { skeletonCode: code, errorsCode: code });
    const result = await readLocal({ ...f.input, selections: [{ file: f.file, start, end }] }, now);
    expect(outcome(result)).toEqual(settled);
    expect(result.cells[0]?.skeleton?.meta.selection?.complete_session).toBe(false);
    expect(result.cells[0]?.skeleton?.meta.outside).toEqual({ truncated: 8, omitted: 2 });
  });
  it.each([0, 1])(
    "admits one selected Claude conversation record only without a selected omission (%s)",
    async (omitted) => {
      const f = fixture();
      f.metadata.platform = "claude";
      const meta = { ...selected(), platform: "claude", omitted };
      Object.assign(meta.selection, { end_record: start, range_records: 1, selected_records: 1 });
      bundle(f, { skeleton: { text: "synthetic", meta }, errors: { text: "", meta } });
      const result = await readLocal(
        { ...f.input, platform: "claude", selections: [{ file: f.file, start, end: start }] },
        now,
      );
      expect(result.status).toBe(omitted ? "incomplete" : "ready");
      expect(result.cells[0]?.reason).toBe(omitted ? "omitted" : "supported-observations");
      expect(result.cells[0]?.skeleton?.meta.outside).toEqual({ truncated: 8, omitted: 2 });
    },
  );
  it("returns boundary headers as pending selection without reading errors or claiming readiness", async () => {
    const f = fixture();
    bundle(f, {
      skeletonCode: `import sys\nassert sys.argv[1:] == ['--boundaries-json']\n${output({ boundaries: [{ fingerprint: start, kind: "message", timestamp: f.input.until, role: "user" }], meta: diagnostic() })}`,
      errorsCode: "raise RuntimeError('errors must not run for boundary listing')\n",
    });
    const result = await readLocal({ ...f.input, boundariesOnly: true }, now);
    expect(result).toMatchObject({
      status: "incomplete",
      cells: [
        { reason: "selection-required", boundaries: { boundaries: [{ fingerprint: start }] } },
      ],
    });
    expect(result.cells[0]?.skeleton).toBeUndefined();
  });
  it.each([
    "global-parse",
    "unknown-link",
    "selection-error",
    "selected-truncation",
    "mismatch",
    "missing",
  ])(
    "holds %s while outside diagnostics cannot hide selected or global incompleteness",
    async (kind) => {
      const f = fixture();
      const meta = selected();
      if (kind === "global-parse") meta.global.parse_errors = 1;
      if (kind === "unknown-link") meta.global.unknown_links = 1;
      if (kind === "selection-error") meta.global.selection_errors = 1;
      if (kind === "selected-truncation") meta.truncated = 1;
      if (kind === "mismatch") meta.selection.end_record = start;
      bundle(f, {
        skeleton: { text: "partial evidence", meta: kind === "missing" ? diagnostic() : meta },
        errors: { text: "", meta: selected() },
      });
      const result = await readLocal(
        { ...f.input, selections: [{ file: f.file, start, end }] },
        now,
      );
      expect(result.status).toBe("incomplete");
      expect(result.cells[0]?.reason).toContain(
        kind === "selected-truncation"
          ? "truncated"
          : kind === "mismatch" || kind === "missing"
            ? "selection-unconfirmed"
            : "global-incomplete",
      );
    },
  );
  it.each([false, true])(
    "does not admit boundary discovery with unknown prior time (boundariesOnly=%s)",
    async (boundariesOnly) => {
      const f = fixture();
      const fetch = bundle(f);
      const result = await readLocal({ ...f.input, priorMs: null, boundariesOnly }, now);
      expect(result).toMatchObject({ status: "incomplete", reason: "unknown-prior-time" });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("rejects an unsolicited selection on a whole-file request", async () => {
    const f = fixture();
    bundle(f, { skeleton: { text: "unexpected subset", meta: selected() } });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      cells: [{ reason: "unexpected-selection" }],
    });
  });
  it.each(["outside", "duplicate", "conflicting-mode"])(
    "rejects %s selector scope",
    async (kind) => {
      const f = fixture();
      const fetch = bundle(f);
      const selection = {
        file: kind === "outside" ? join(f.histories, "other.jsonl") : f.file,
        start,
        end,
      };
      const result = await readLocal(
        {
          ...f.input,
          selections: kind === "duplicate" ? [selection, selection] : [selection],
          boundariesOnly: kind === "conflicting-mode",
        },
        now,
      );
      expect(result.status).toBe("incomplete");
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("never reuses the former scope after a boundary change", async () => {
    const f = fixture();
    bundle(f, {
      skeleton: { text: "selected", meta: selected() },
      errors: { text: "", meta: selected() },
    });
    const initial = await readLocal(
      { ...f.input, selections: [{ file: f.file, start, end }] },
      now,
    );
    expect(outcome(initial)).toEqual(settled);
    expect(
      await readLocal(
        { ...f.input, selections: [{ file: f.file, start, end: start }], previous: initial },
        now,
      ),
    ).toMatchObject({
      status: "incomplete",
      reason: "changed-local-scope",
    });
  });
});

describe("one retained local allowance", () => {
  it.each(["unknown", "quota", "expired", "future", "changed-prior"])(
    "holds %s before acquiring a reader or starting judgment",
    async (kind) => {
      const f = fixture();
      const fetch = bundle(f);
      const input = {
        ...f.input,
        priorMs: kind === "unknown" ? null : kind === "expired" ? 900000 : 0,
        quota: kind === "quota",
        ...(kind === "future"
          ? { allowance: { started: instant + 1, priorMs: 0, deadline: instant + 900001 } }
          : {}),
        ...(kind === "changed-prior"
          ? { allowance: { started: instant, priorMs: 1000, deadline: instant + 899000 } }
          : {}),
      };
      expect((await readLocal(input, now)).status).toBe("incomplete");
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("does not reset intake's deadline at prepare", async () => {
    const f = fixture();
    const allowance = { started: instant - 900000, priorMs: 0, deadline: instant };
    const fetch = bundle(f);
    const result = await prepare(
      {
        ...f.input,
        allowance,
        material: digest("new repair"),
        known: [],
        flags: ["mode:non-interactive", "depth:lightweight"],
      },
      now,
    );
    expect(result).toMatchObject({ status: "incomplete", reason: "deadline", elapsedMs: 900000 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("limits each external command to the retained remaining time", async () => {
    const f = fixture();
    bundle(f, { skeletonCode: "import time\ntime.sleep(2)\n" });
    // The test owns the clock: each command started before the stdin reader moves it 100 seconds,
    // so those five run on minutes of real time and the skeleton read starts with 100 ms left.
    const priorMs = 399900;
    const deadline = instant + 900000 - priorMs;
    let clock = instant;
    const left: number[] = [];
    children.refuse = ({ options }) => {
      left.push(deadline - clock);
      if (options.input === undefined) clock += 100000;
      return undefined;
    };
    const result = await readLocal({ ...f.input, priorMs }, () => clock);
    expect(result).toMatchObject({ status: "incomplete", reason: "reader-timeout" });
    expect(stdinStarts()).toEqual([["extract-skeleton.py", 100]]);
    expect(children.starts.map((start) => start.options.timeout)).toEqual(left);
  });
});

describe("a reader handed stdin that does not answer", () => {
  it("waits 15 seconds for a stdin reader and the remaining allowance for every other command", async () => {
    const f = fixture();
    bundle(f);
    expect(outcome(await readLocal(f.input, now))).toEqual(settled);
    expect(stdinStarts()).toEqual([
      ["extract-skeleton.py", 15000],
      ["extract-errors.py", 15000],
    ]);
    const others = children.starts.filter((start) => start.options.input === undefined);
    expect(others.length).toBeGreaterThanOrEqual(5);
    expect(new Set(others.map((start) => start.options.timeout))).toEqual(new Set([900000]));
  });
  it("waits 15 seconds for the boundary listing as well", async () => {
    const f = fixture();
    bundle(f, { skeletonCode: output({ boundaries: [], meta: diagnostic() }) });
    await readLocal({ ...f.input, boundariesOnly: true }, now);
    expect(stdinStarts()).toEqual([["extract-skeleton.py", 15000]]);
  });
  it("starts a stopped stdin reader once more with the same input and the remaining allowance", async () => {
    const f = fixture();
    bundle(f);
    let clock = instant;
    children.refuse = ({ options }) => {
      if (options.input === undefined || clock !== instant) return undefined;
      clock += 15000;
      return timedOut();
    };
    expect(outcome(await readLocal(f.input, () => clock))).toEqual(settled);
    expect(stdinStarts()).toEqual([
      ["extract-skeleton.py", 15000],
      ["extract-skeleton.py", 885000],
      ["extract-errors.py", 15000],
    ]);
    const [first, second] = children.starts.filter((start) => start.options.input !== undefined);
    expect({ ...second, options: { ...second!.options, timeout: 15000 } }).toEqual(first);
    expect(String(first!.options.input)).toBe(
      "private input passed only to the external readers\n",
    );
  });
  it("ends on reader-timeout when the second start is stopped too, having started the reader twice", async () => {
    const f = fixture();
    bundle(f);
    children.refuse = ({ options }) => (options.input === undefined ? undefined : timedOut());
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      reason: "reader-timeout",
    });
    expect(stdinStarts()).toEqual([
      ["extract-skeleton.py", 15000],
      ["extract-skeleton.py", 900000],
    ]);
  });
  it("does not start the reader again once the allowance has run out", async () => {
    const f = fixture();
    bundle(f);
    let clock = instant;
    children.refuse = ({ options }) => {
      if (options.input === undefined) return undefined;
      clock += 900000;
      return timedOut();
    };
    expect(await readLocal(f.input, () => clock)).toMatchObject({
      status: "incomplete",
      reason: "reader-timeout",
    });
    expect(stdinStarts()).toEqual([["extract-skeleton.py", 15000]]);
  });
  it("does not start the reader again when the first wait was the whole remaining allowance", async () => {
    const f = fixture();
    bundle(f);
    children.refuse = ({ options }) => (options.input === undefined ? undefined : timedOut());
    expect(await readLocal({ ...f.input, priorMs: 885000 }, now)).toMatchObject({
      status: "incomplete",
      reason: "reader-timeout",
    });
    expect(stdinStarts()).toEqual([["extract-skeleton.py", 15000]]);
  });
  it("does not start a reader again that ended on its own", async () => {
    const f = fixture();
    bundle(f, { skeletonCode: "import sys\nsys.stdin.buffer.read()\nsys.exit(3)\n" });
    expect(await readLocal(f.input, now)).toMatchObject({
      status: "incomplete",
      reason: "reader-process-failed",
    });
    expect(stdinStarts()).toEqual([["extract-skeleton.py", 15000]]);
  });
});

describe("bounded external file streaming", () => {
  let wired = 0;
  const start = digest("stream start");
  const end = digest("stream end");
  const sha256 = digest("fixed source prefix");
  const streamed = () => ({ started: instant, deadline: instant + 180000, sources: [] });
  function wire(
    f: ReturnType<typeof fixture>,
    extra: {
      prefix?: number;
      appended?: number;
      hash?: string;
      indexBytes?: number;
      indexEntries?: number;
      boundary?: boolean;
      deadline?: number;
      discover?: string;
    } = {},
  ) {
    f.input.cache = join(f.root, `stream-fixture-${++wired}`);
    const prefix = extra.prefix ?? statSync(f.file).size;
    const coverage = {
      prefix_bytes: prefix,
      prefix_sha256: extra.hash ?? sha256,
      appended_bytes: extra.appended ?? 0,
      complete_source: !extra.appended,
    };
    const scan = {
      bytes: prefix,
      passes: 1,
      elapsed_ms: 2,
      peak_rss_bytes: 100000,
      index_entries: extra.indexEntries ?? 1,
      index_bytes: extra.indexBytes ?? 128,
      additional_disk_bytes: 0,
    };
    const meta = {
      ...diagnostic(),
      coverage,
      scan,
      selection: {
        mode: "window",
        start_record: start,
        end_record: end,
        valid: true,
        reason: null,
        total_records: 4,
        range_records: 2,
        selected_records: 2,
        closure_records: 0,
        outside_records: 2,
        complete_session: false,
      },
      global: {
        unsupported: false,
        parse_errors: 0,
        identity_conflicts: 0,
        unknown_records: 0,
        unmatched_calls: 0,
        unmatched_results: 0,
        unknown_links: 0,
        selection_errors: 0,
      },
      outside: { omitted: 0, truncated: 0 },
    };
    const args = `import sys
assert '--file-input' in sys.argv
assert sys.argv[sys.argv.index('--prefix-bytes')+1] == '${prefix}'
assert sys.argv[sys.argv.index('--deadline-ms')+1] == '${extra.deadline ?? instant + 180000}'
assert sys.stdin.read() == ''
`;
    const selectedArgs = `assert sys.argv[sys.argv.index('--prefix-sha256')+1] == '${extra.hash ?? sha256}'
assert sys.argv[sys.argv.index('--since')+1] == '${f.input.since}'
assert sys.argv[sys.argv.index('--until')+1] == '${f.input.until}'
`;
    bundle(f, {
      discover: extra.discover,
      metadataCode:
        args + output({ sessions: [f.metadata], meta: { parse_errors: 0, coverage, scan } }),
      skeletonCode:
        args +
        selectedArgs +
        (extra.boundary
          ? `assert sys.argv[sys.argv.index('--boundary-role')+1] == 'user'
` +
            output({
              boundaries: [
                { fingerprint: start, kind: "message", timestamp: f.input.until, role: "user" },
              ],
              meta,
            })
          : output(withCensus(f, { text: "selected correction", meta }))),
      errorsCode: args + selectedArgs + output(withCensus(f, { text: "", meta })),
    });
    return { coverage, scan };
  }
  it("streams a source larger than the legacy limit with no stdin copy and retains scan receipts", async () => {
    const f = fixture();
    truncateSync(f.file, 9 * 1024 * 1024);
    wire(f);
    const result = await readLocal(
      { ...f.input, streamed: streamed(), selections: [{ file: f.file, start, end }] },
      now,
    );
    expect(outcome(result)).toEqual(settled);
    expect(result.streamed?.sources).toEqual([{ file: f.file, bytes: 9 * 1024 * 1024, sha256 }]);
    expect(result.scans?.map((entry) => entry.reader)).toEqual(["metadata", "skeleton", "errors"]);
    expect(result.scans?.reduce((sum, entry) => sum + entry.scan.bytes, 0)).toBe(27 * 1024 * 1024);
    expect((await readLocal(f.input, now)).cells[0]?.reason).toBe("oversized-or-invalid-file");
  });
  it("retains the same fixed prefix and deadline from boundary discovery through selection, excluding append", async () => {
    const f = fixture();
    const prefix = statSync(f.file).size;
    wire(f, { boundary: true });
    const listing = await readLocal(
      { ...f.input, streamed: streamed(), boundariesOnly: true, boundaryRole: "user" },
      now,
    );
    expect(listing.cells[0]?.reason).toBe("selection-required");
    truncateSync(f.file, prefix + 500);
    wire(f, { prefix, appended: 500 });
    const result = await readLocal(
      {
        ...f.input,
        cache: join(f.root, "continued-cache"),
        allowance: { ...listing.allowance, priorMs: f.input.priorMs },
        streamed: listing.streamed,
        selections: [{ file: f.file, start, end }],
      },
      () => instant + 60000,
    );
    expect(outcome(result)).toEqual(settled);
    expect(result.streamed?.deadline).toBe(instant + 180000);
    expect(
      result.scans?.every(
        (entry) => entry.coverage.appended_bytes === 500 && !entry.coverage.complete_source,
      ),
    ).toBe(true);
  });
  it("uses period overlap for a long source while forwarding the exact selected period", async () => {
    const f = fixture();
    f.metadata.ts = new Date(instant - 2 * 86400000).toISOString();
    f.metadata.last_ts = new Date(instant + 86400000).toISOString();
    wire(f);
    expect(
      outcome(
        await readLocal(
          { ...f.input, streamed: streamed(), selections: [{ file: f.file, start, end }] },
          now,
        ),
      ),
    ).toEqual(settled);
  });
  it("refuses changed prefix bytes, excessive index allocation and absent explicit selection", async () => {
    const f = fixture();
    const bytes = statSync(f.file).size;
    wire(f, { hash: digest("modified prefix") });
    expect(
      await readLocal(
        {
          ...f.input,
          streamed: { ...streamed(), sources: [{ file: f.file, bytes, sha256 }] },
          selections: [{ file: f.file, start, end }],
        },
        now,
      ),
    ).toMatchObject({ status: "incomplete", reason: "streamed-source-mismatch" });
    wire(f, { indexEntries: 400001 });
    expect(
      (
        await readLocal(
          { ...f.input, streamed: streamed(), selections: [{ file: f.file, start, end }] },
          now,
        )
      ).status,
    ).toBe("incomplete");
    wire(f, { indexBytes: 48 * 1024 * 1024 + 1 });
    expect(
      (
        await readLocal(
          { ...f.input, streamed: streamed(), selections: [{ file: f.file, start, end }] },
          now,
        )
      ).status,
    ).toBe("incomplete");
    expect(await readLocal({ ...f.input, streamed: streamed() }, now)).toMatchObject({
      reason: "streamed-selection-required",
    });
  });
  it("refuses elapsed or extended streaming deadlines before acquiring readers", async () => {
    const f = fixture();
    const fetch = bundle(f);
    const allowance = { started: instant, deadline: instant + 900000, priorMs: 0 };
    for (const deadline of [instant + 180001, instant + 900000]) {
      expect(
        await readLocal(
          { ...f.input, allowance, streamed: { ...streamed(), deadline }, boundariesOnly: true },
          now,
        ),
      ).toMatchObject({ reason: "invalid-streamed-deadline" });
    }
    expect(
      await readLocal(
        { ...f.input, allowance, streamed: streamed(), boundariesOnly: true },
        () => instant + 180000,
      ),
    ).toMatchObject({ reason: "invalid-streamed-deadline" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("shortens the streaming deadline to the retained original learning allowance", async () => {
    const f = fixture();
    bundle(f);
    const allowance = { started: instant - 850000, deadline: instant + 50000, priorMs: 0 };
    expect(
      await readLocal({ ...f.input, allowance, streamed: streamed(), boundariesOnly: true }, now),
    ).toMatchObject({ reason: "invalid-streamed-deadline" });
    wire(f, { deadline: allowance.deadline });
    expect(
      outcome(
        await readLocal(
          {
            ...f.input,
            allowance,
            streamed: { ...streamed(), deadline: allowance.deadline },
            selections: [{ file: f.file, start, end }],
          },
          now,
        ),
      ),
    ).toEqual(settled);
  });
  it("refuses sources exceeding the aggregate cap and snapshots outside explicit files", async () => {
    const f = fixture();
    truncateSync(f.file, 1024 * 1024 * 1024 + 1);
    bundle(f);
    expect(
      (await readLocal({ ...f.input, streamed: streamed(), boundariesOnly: true }, now)).cells[0]
        ?.reason,
    ).toBe("oversized-or-invalid-file");
    expect(
      await readLocal(
        {
          ...f.input,
          streamed: {
            ...streamed(),
            sources: [{ file: join(f.histories, "foreign"), bytes: 20, sha256 }],
          },
          boundariesOnly: true,
        },
        now,
      ),
    ).toMatchObject({ reason: "invalid-source-snapshot" });
  });
  it("counts source bytes across explicit files rather than granting each file a fresh cap", async () => {
    const f = fixture();
    const other = join(f.histories, "second.jsonl");
    const size = 550 * 1024 * 1024;
    truncateSync(f.file, size);
    writeFileSync(other, "");
    truncateSync(other, size);
    wire(f, { boundary: true, discover: `printf '%s\\n' '${f.file}' '${other}'\n` });
    const result = await readLocal(
      {
        ...f.input,
        files: [f.file, other],
        streamed: streamed(),
        boundariesOnly: true,
        boundaryRole: "user",
      },
      now,
    );
    expect(result).toMatchObject({
      status: "incomplete",
      reason: "streamed-source-total-too-large",
    });
    expect(result.scans?.every((entry) => entry.file === f.file)).toBe(true);
    expect(result.scans).toHaveLength(2);
  });
  it("retains incomplete scan measurements without treating an unverified prefix as coverage", async () => {
    const f = fixture();
    const coverage = {
      prefix_bytes: statSync(f.file).size,
      prefix_sha256: null,
      appended_bytes: null,
      complete_source: false,
    };
    const scan = {
      bytes: 20,
      passes: 1,
      elapsed_ms: 10,
      peak_rss_bytes: 100000,
      index_entries: 400000,
      index_bytes: 30000000,
      additional_disk_bytes: 0,
    };
    bundle(f, { metadata: { sessions: [], meta: { parse_errors: 0, coverage, scan } } });
    const result = await readLocal({ ...f.input, streamed: streamed(), boundariesOnly: true }, now);
    expect(result.status).toBe("incomplete");
    expect(result.streamed?.sources).toEqual([]);
    expect(result.scans?.[0]).toMatchObject({ coverage, scan });
  });
  it("requires a selection for every streamed file and holds unprovable period bounds", async () => {
    const f = fixture();
    const fetch = bundle(f);
    expect(
      await readLocal(
        {
          ...f.input,
          files: [f.file, join(f.histories, "other.jsonl")],
          streamed: streamed(),
          selections: [{ file: f.file, start, end }],
        },
        now,
      ),
    ).toMatchObject({ reason: "streamed-selection-required" });
    expect(fetch).not.toHaveBeenCalled();
    f.metadata.ts = "";
    wire(f);
    const result = await readLocal(
      { ...f.input, streamed: streamed(), selections: [{ file: f.file, start, end }] },
      now,
    );
    expect(result.cells[0]?.reason).toBe("unknown-period");
    expect(result.status).toBe("incomplete");
  });
});
