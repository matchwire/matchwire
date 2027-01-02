#!/usr/bin/env node
// Trusted preparation; the PR tree is inert file data, never an execution cwd.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  capture,
  sameSubject,
  transport,
  type Transport,
  type Identity,
} from "./review-receipt.ts";
import {
  canWrite,
  eligible,
  row,
  route,
  routing,
  upstream,
  stringValue,
  integerValue,
} from "./review-trigger.ts";

export const ACTION_PIN = "bbf0250c9672175517039bce8e01e0ec1dfc7b23"; // v1.0.298
export const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["PASS", "CHANGES_REQUESTED"] },
    summary: { type: "string", maxLength: 65536 },
  },
  required: ["verdict", "summary"],
  additionalProperties: false,
};
export const GRAPH_TOOLS = [
  "get_pr_impact",
  "query_graph",
  "get_node",
  "get_neighbors",
  "shortest_path",
  "get_community",
  "god_nodes",
  "graph_stats",
];
type Context = {
  identity: Identity;
  actor: Record<string, unknown>;
  directory: string;
  upstream: { run: number; attempt: number };
};
// What the inline-comment steps address: a pull request and the head under review.
type Subject = { repo: { name: string }; pr: number; head: { sha: string } };
type Comment = Record<string, unknown>;
// The account that the job's own token writes as. Other jobs write as it too.
export const BOT = "github-actions[bot]";
type Kind = "pulls/comments" | "pulls/reviews" | "issues/comments";
function pages(t: Transport, identity: Subject, kind: Kind) {
  const [root, leaf] = kind.split("/");
  const result: Record<string, unknown>[] = [];
  for (let page = 1; ; page++) {
    const batch = t.api(
      `repos/${identity.repo.name}/${root}/${identity.pr}/${leaf}?per_page=100&page=${page}`,
    );
    assert(Array.isArray(batch), `${kind} unreadable`);
    result.push(...batch.map(row));
    if (batch.length < 100) return result;
    assert(page < 100, `${kind} pagination limit`);
  }
}
export function comments(t: Transport, identity: Subject) {
  return pages(t, identity, "pulls/comments");
}
// What was written on the pull request, as the text file that the reviewer
// reads. Anyone can open a pull request between two branches of a public
// repository and comment on it, so each text needs an author with write access.
// The reviewer's own earlier findings are in it, so that it does not repeat them.
export function conversation(t: Transport, identity: Subject) {
  const known = new Map<string, boolean>();
  const trusted = (value: unknown) => {
    if (!value) return false;
    const user = row(value);
    if (user.type !== "User") return false;
    const login = stringValue(user.login);
    const answer = known.get(login) ?? canWrite(t.api, identity.repo.name, login);
    known.set(login, answer);
    return answer;
  };
  const own = (c: Comment) => c.user && row(c.user).login === BOT;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const pr = row(t.api(`repos/${identity.repo.name}/pulls/${identity.pr}`));
  const findings = [...comments(t, identity), ...pages(t, identity, "pulls/reviews")];
  const said = [
    ...findings.filter((c) => own(c) || trusted(c.user)),
    ...pages(t, identity, "issues/comments").filter((c) => trusted(c.user)),
  ]
    .filter((c) => text(c.body))
    .map((c) => ({ c, at: text(c.created_at ?? c.submitted_at) }))
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(({ c, at }) => {
      const head = [own(c) ? "You, in an earlier review" : row(c.user).login, at, c.path];
      const place = [`comment ${c.id}`, c.in_reply_to_id && `answers comment ${c.in_reply_to_id}`];
      return `## ${[...head, ...place].filter(Boolean).join(", ")}\n\n${text(c.body)}`;
    });
  const shown = trusted(pr.user);
  const hidden = "Not shown: the author has no write access.";
  return `${[
    "# Title",
    shown ? text(pr.title) : hidden,
    "# Description",
    shown ? text(pr.body) || "Empty." : hidden,
    "# Comments",
    ...(said.length ? said : ["None."]),
  ].join("\n\n")}\n`;
}
function required(value: string | undefined) {
  assert(value, "required environment value missing");
  return value;
}
function output(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    assert(!/[\r\n]/.test(value));
    appendFileSync(required(process.env.GITHUB_OUTPUT), `${key}=${value}\n`);
  }
}
const MAX_BUFFER = 256 * 1024 * 1024;
function git(args: string[], maxBuffer = MAX_BUFFER) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { maxBuffer });
}
export async function materialize(
  head: string,
  control: string,
  destination: string,
  maxBuffer = MAX_BUFFER,
) {
  const files = (revision: string) =>
    git(["ls-tree", "-rz", revision], maxBuffer)
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const split = entry.indexOf("\t");
        const [mode, kind, oid] = entry.slice(0, split).split(" ");
        const path = entry.slice(split + 1);
        assert(
          path && !path.startsWith("/") && !path.split("/").some((p) => p === ".." || p === ".git"),
          "unsafe source path",
        );
        assert(
          kind === "blob" && ["100644", "100755", "120000"].includes(mode ?? ""),
          "submodules are not review source",
        );
        return { path, oid: required(oid), mode };
      });
  const headFiles = files(head);
  // Ignore rules are tool inputs. Replace every nested rule with trusted control's rules.
  const isIgnore = (path: string) => [".gitignore", ".graphifyignore"].includes(basename(path));
  const selected = [
    ...headFiles.filter((f) => !isIgnore(f.path) && !f.path.startsWith("graphify-out/")),
    ...files(control).filter((f) => isIgnore(f.path)),
  ];
  // The blobs arrive as one stream and leave as they arrive: resident memory is one chunk
  // plus the header under parse, whatever the tree or its largest blob weighs.
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "cat-file", "--batch"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  closed.catch(() => {}); // observed below; a spawn failure rejects it while the stream still drains
  let stdin: Error | undefined;
  child.stdin.on("error", (error) => {
    stdin = error;
  });
  child.stdin.end(selected.map((f) => `${f.oid}\n`).join(""));
  let index = 0,
    header = "",
    remaining = 0,
    terminator = false,
    fd = -1;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      let cursor = 0;
      while (cursor < chunk.length) {
        if (terminator) {
          assert(chunk[cursor] === 10, "blob terminator missing");
          cursor++;
          terminator = false;
        } else if (fd < 0) {
          const end = chunk.indexOf(10, cursor);
          header += chunk.subarray(cursor, end < 0 ? chunk.length : end).toString();
          assert(header.length <= 128, "unreadable cat-file header");
          if (end < 0) break;
          cursor = end + 1;
          const file = selected[index];
          assert(file, "trailing cat-file output");
          index++;
          const [oid, kind, size] = header.split(" ");
          header = "";
          assert(
            oid === file.oid && kind === "blob" && size && /^\d+$/.test(size),
            `${file.path} is not a readable blob`,
          );
          remaining = Number(size);
          assert(Number.isSafeInteger(remaining));
          const path = join(destination, file.path);
          mkdirSync(dirname(path), { recursive: true });
          // Symlink blobs remain text: neither graphify nor model readers can follow them.
          fd = openSync(path, "wx", 0o400);
        } else {
          const take = Math.min(remaining, chunk.length - cursor);
          for (let written = 0; written < take; )
            written += writeSync(fd, chunk, cursor + written, take - written);
          cursor += take;
          remaining -= take;
        }
        if (fd >= 0 && remaining === 0) {
          closeSync(fd);
          fd = -1;
          terminator = true;
        }
      }
    }
  } catch (error) {
    child.kill();
    await closed.catch(() => {});
    throw error;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  const [code] = await closed;
  assert(code === 0 && !stdin, `git cat-file failed: ${stdin?.message ?? code}`);
  assert(
    index === selected.length && fd < 0 && !terminator && header === "",
    "incomplete source materialization",
  );
}
export function guard(t: Transport, context: Context) {
  assert(context.upstream, "upstream identity missing");
  const source = upstream(t.api, context.identity.repo, context.upstream);
  assert(
    source.pr === context.identity.pr && source.run.head_sha === context.identity.head.sha,
    "upstream subject moved",
  );
  assert.deepEqual(source.run.actor, context.actor, "upstream actor moved");
  eligible(
    t.api,
    context.identity.repo.name,
    context.identity.pr,
    context.identity.head.sha,
    context.actor,
  );
  sameSubject(
    capture(t, context.identity.repo, context.identity.pr),
    context.identity,
    "review subject moved",
  );
}
// One review body as GitHub takes it, and one argument as the runner's exec carries it.
const REVIEW_BODY_BYTES = 65536;
const landed = (posted: Comment[]) => (comment: Comment) =>
  posted.some((c) => c.path === comment.path && c.body === comment.body);
// A comment GitHub refused — a line of an image, of a deleted file, outside the
// diff — has no other copy. Its place and text, as the caller cleaned them
// (`writable`), are written down: to the log, and to the pull request as the
// text of one review that neither approves nor requests changes. True once
// that review is read back from the head.
function keep(t: Transport, identity: Subject, unposted: Comment[], log: (line: string) => void) {
  // One JSON line each: the text is the model's, and a line of it that starts
  // with `::` would reach the runner as a workflow command.
  for (const { path, startLine, line, body } of unposted)
    log(
      `review-prepare: unposted inline comment ${JSON.stringify({ path, startLine, line, body })}`,
    );
  try {
    const body = [
      "These inline comments could not be attached to a line of the diff (an image, a deleted file, or a line outside the diff). Their text is kept here.",
      ...unposted.map(
        (c) =>
          `**\`${c.path}\`${c.line === undefined ? "" : c.startLine === undefined ? `, line ${c.line}` : `, lines ${c.startLine}–${c.line}`}**\n\n${c.body ?? ""}`,
      ),
    ].join("\n\n");
    assert(Buffer.byteLength(body) <= REVIEW_BODY_BYTES, "review text too large");
    t.mutate("POST", `repos/${identity.repo.name}/pulls/${identity.pr}/reviews`, {
      commit_id: identity.head.sha,
      event: "COMMENT",
      body,
    });
    assert(
      pages(t, identity, "pulls/reviews").some(
        (r) =>
          row(r.user).login === BOT &&
          r.commit_id === identity.head.sha &&
          r.state === "COMMENTED" &&
          String(r.body).trim() === body.trim(),
      ),
      "review not read back",
    );
    log(`review-prepare: kept ${unposted.length} unposted inline comment(s) as review text.`);
    return true;
  } catch (error) {
    log(
      `review-prepare: unposted inline comments are kept in this log only (${error instanceof Error ? error.message.split("\n")[0] : "review not written"}).`,
    );
    return false;
  }
}
// After the publisher: every buffered comment it was to post is on the captured
// head, or is kept (`keep`) as the text of one review read back from that head,
// cleaned (`writable`) — the publisher's own redaction never sees a text it did
// not post. A comment that is neither, or whose text had to be
// withheld, fails the step. Whether the pull request is approved is the
// verdict's alone: a kept comment neither passes nor blocks.
export function verify(
  t: Transport,
  context: Context,
  pending: Comment[],
  before: number[],
  clean: Clean,
  log: (line: string) => void = console.log,
) {
  guard(t, context);
  const { identity } = context;
  const posted = comments(t, identity).filter(
    (c) => !before.includes(integerValue(c.id)) && row(c.user).login === BOT,
  );
  assert(
    posted.every((c) => c.commit_id === identity.head.sha),
    "posted inline comment head mismatch",
  );
  const unposted = pending
    .filter((comment) => comment.confirmed !== false && !landed(posted)(comment))
    .map((comment) => writable(comment, clean));
  assert(
    unposted.length === 0 ||
      (keep(t, identity, unposted, log) && unposted.every((comment) => !comment.withheld)),
    "buffered inline comment was not posted",
  );
  log(`Verified ${posted.length} inline comments against the captured head.`);
}
type Clean = (text: string) => string;
const CLEANING = "src/github/utils/sanitizer.ts";
// How the pinned action cleans a comment's text when its inline-comment tool is
// called, by the action's own functions in the checkout the runner made of it.
export async function actionCleaning(action: string): Promise<Clean> {
  const own: Record<string, unknown> = await import(
    pathToFileURL(join(action, CLEANING)).href
  ).catch((error: Error) => {
    throw new Error(
      `the pinned action's cleaning (${CLEANING}) did not load: ${error.message.split("\n")[0]}`,
    );
  });
  const step = (name: string): Clean => {
    const run = own[name];
    assert(typeof run === "function", `the pinned action's cleaning (${CLEANING}) has no ${name}`);
    return (text) => {
      const result: unknown = run(text);
      assert(
        typeof result === "string",
        `the pinned action's cleaning (${CLEANING}): ${name} returned no text`,
      );
      return result;
    };
  };
  const sanitizeContent = step("sanitizeContent");
  const redactSecrets = step("redactSecrets");
  return (text) => redactSecrets(sanitizeContent(text));
}
export const WITHHELD = "(The text of this comment could not be read, and is not shown.)";
// What `verify` may write down of a buffered comment: its file and its text
// cleaned as the action cleans a text, its lines only as numbers. Nothing of the
// session's own words reaches the log or the pull request before this — a body
// that is not text is withheld, and the place alone is kept.
function writable(comment: Comment, clean: Clean) {
  assert(typeof comment.path === "string", "unreadable inline comment");
  const number = (value: unknown) => (typeof value === "number" ? value : undefined);
  const place = {
    path: clean(comment.path),
    startLine: number(comment.startLine),
    line: number(comment.line),
  };
  return typeof comment.body === "string"
    ? { ...place, body: clean(comment.body), withheld: false }
    : { ...place, body: WITHHELD, withheld: true };
}
// The comments of the inline-comment tool's buffer, one a line, bound to the
// captured head. The body arrives cleaned by the action. The path is cleaned
// here by the same rules, so that the publisher and `verify` read the same values.
export function buffered(text: string, head: string, clean: Clean): Comment[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const comment = row(JSON.parse(line));
      assert(
        comment.commit_id === undefined || comment.commit_id === head,
        "inline comment targets another head",
      );
      assert(typeof comment.path === "string", "unreadable inline comment");
      return { ...comment, path: clean(comment.path), commit_id: head };
    });
}
export function structured(dir: string, text: string, outcome: string) {
  assert(
    outcome === "success" && Buffer.byteLength(text) <= 65536,
    "unsuccessful structured result",
  );
  const value = row(JSON.parse(text));
  assert.deepEqual(Object.keys(value).sort(), ["summary", "verdict"]);
  assert(
    ["PASS", "CHANGES_REQUESTED"].includes(stringValue(value.verdict)) &&
      typeof value.summary === "string",
    "invalid structured review",
  );
  writeFileSync(join(dir, "verdict.txt"), stringValue(value.verdict), { flag: "wx", mode: 0o600 });
  writeFileSync(join(dir, "review-summary.md"), value.summary, { flag: "wx", mode: 0o600 });
}
async function main() {
  const env = process.env,
    mode = process.argv[2];
  if (mode === "structured") {
    try {
      structured(
        required(env.ATTEMPT_DIR),
        env.STRUCTURED_OUTPUT ?? "",
        required(env.REVIEW_OUTCOME),
      );
      output({ ok: "true" });
    } catch {
      output({ ok: "false" });
    }
    return;
  }
  if (mode === "attempt") {
    const config = mkdtempSync(join(required(env.RUNNER_TEMP), "review-config-"));
    rmSync("/tmp/inline-comments-buffer.jsonl", { force: true });
    const context: Context = JSON.parse(readFileSync(required(env.REVIEW_CONTEXT), "utf8"));
    const t = transport(context.identity.repo.name, context.identity.pr);
    guard(t, context);
    writeFileSync(
      join(context.directory, "comments-before.json"),
      JSON.stringify(comments(t, context.identity).map((c) => c.id)),
      { mode: 0o600 },
    );
    output({ config });
    return;
  }
  if (mode === "event") {
    const event = row(JSON.parse(readFileSync(required(env.GITHUB_EVENT_PATH), "utf8")));
    assert(env.GITHUB_EVENT_NAME === "workflow_run", "unsupported event");
    const repo = { id: Number(env.REPOSITORY_ID), name: required(env.REPO) };
    const t = transport(repo.name, 1);
    const native = row(t.api(`repos/${repo.name}/actions/runs/${env.GITHUB_RUN_ID}`));
    assert(
      native.event === "workflow_run" &&
        native.head_sha === env.WORKFLOW_SHA &&
        native.path === ".github/workflows/claude-review.yml",
      "untrusted control checkout",
    );
    const ref = route(native.display_title);
    assert.deepEqual(ref, {
      run: row(event.workflow_run).id,
      attempt: row(event.workflow_run).run_attempt,
    });
    const source = upstream(t.api, repo, ref);
    assert(
      routing(native.display_title).pr === source.pr &&
        routing(native.display_title).head === source.run.head_sha,
      "wrong review routing subject",
    );
    const pr = source.pr;
    const head = stringValue(source.run.head_sha);
    const actor = row(source.run.actor);
    eligible(t.api, repo.name, pr, head, actor);
    const identity = capture(transport(repo.name, pr), repo, pr);
    assert(identity.head.sha === head);
    const directory = mkdtempSync(join(required(env.RUNNER_TEMP), "review-data-"));
    const context: Context = {
      identity,
      actor,
      directory,
      upstream: ref,
    };
    const path = join(directory, "context.json");
    writeFileSync(path, JSON.stringify(context), { mode: 0o400 });
    output({
      pr: String(pr),
      base: identity.base.ref,
      context: path,
      directory,
      schema: JSON.stringify(OUTPUT_SCHEMA),
    });
    for (const [key, value] of Object.entries({ PR: String(pr), REVIEW_CONTEXT: path }))
      appendFileSync(required(env.GITHUB_ENV), `${key}=${value}\n`);
    return;
  }
  const context: Context = JSON.parse(readFileSync(required(env.REVIEW_CONTEXT), "utf8"));
  const t = transport(context.identity.repo.name, context.identity.pr);
  guard(t, context);
  if (mode === "comments") {
    const action = required(env.ACTION_DIR);
    assert(
      action.endsWith(`/anthropics/claude-code-action/${ACTION_PIN}`),
      "wrong inline publisher",
    );
    // Loaded in every run, so that a pin whose cleaning this step cannot use
    // shows in the first review, not in the first that buffers a comment.
    const clean = await actionCleaning(action);
    const buffer = "/tmp/inline-comments-buffer.jsonl";
    const pending = existsSync(buffer)
      ? buffered(readFileSync(buffer, "utf8"), context.identity.head.sha, clean)
      : [];
    if (pending.length)
      writeFileSync(buffer, `${pending.map((c) => JSON.stringify(c)).join("\n")}\n`, {
        mode: 0o600,
      });
    const [owner, repo] = context.identity.repo.name.split("/");
    execFileSync(
      "bun",
      [
        "--no-env-file",
        `--config=${action}/bunfig.toml`,
        "run",
        join(action, "src/entrypoints/post-buffered-inline-comments.ts"),
      ],
      {
        env: {
          ...env,
          GITHUB_TOKEN: env.GH_TOKEN,
          REPO_OWNER: owner,
          REPO_NAME: repo,
          PR_NUMBER: String(context.identity.pr),
          ANTHROPIC_API_KEY: "",
        },
        stdio: "inherit",
      },
    );
    verify(
      t,
      context,
      pending,
      JSON.parse(readFileSync(join(context.directory, "comments-before.json"), "utf8")),
      clean,
    );
    return;
  }
  if (mode === "source") {
    git([
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "fetch",
      "--no-tags",
      "origin",
      context.identity.head.sha,
    ]);
    git([
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "fetch",
      "--no-tags",
      "origin",
      required(env.WORKFLOW_SHA),
    ]);
    const source = join(context.directory, "source");
    mkdirSync(source);
    await materialize(context.identity.head.sha, required(env.WORKFLOW_SHA), source);
    writeFileSync(join(context.directory, "diff.patch"), t.diff(context.identity), {
      flag: "wx",
      mode: 0o400,
    });
    writeFileSync(join(context.directory, "metadata.json"), JSON.stringify(context.identity), {
      flag: "wx",
      mode: 0o400,
    });
    writeFileSync(join(context.directory, "conversation.md"), conversation(t, context.identity), {
      flag: "wx",
      mode: 0o400,
    });
    output({ source });
    return;
  }
  if (mode === "mcp") {
    const action = resolve(
      required(env.RUNNER_WORKSPACE),
      "..",
      "_actions",
      "anthropics",
      "claude-code-action",
      ACTION_PIN,
    );
    assert(
      existsSync(join(action, "src/mcp/github-inline-comment-server.ts")),
      "pinned action path missing",
    );
    const [owner, repo] = context.identity.repo.name.split("/");
    const config = {
      mcpServers: {
        graphify: {
          command: join(required(env.pythonLocation), "bin/python"),
          args: [
            "-I",
            "-m",
            "graphify.serve",
            join(context.directory, "source/graphify-out/graph.json"),
          ],
        },
        github_inline_comment: {
          command: "bun",
          args: [
            "--no-env-file",
            `--config=${action}/bunfig.toml`,
            "run",
            join(action, "src/mcp/github-inline-comment-server.ts"),
          ],
          env: {
            REPO_OWNER: owner,
            REPO_NAME: repo,
            PR_NUMBER: String(context.identity.pr),
            GITHUB_API_URL: "https://api.github.com",
            CLASSIFY_INLINE_COMMENTS: "true",
          },
        },
      },
    };
    output({
      config: JSON.stringify(config),
      allowed_tools: GRAPH_TOOLS.map((t) => `mcp__graphify__${t}`).join(","),
      action,
    });
    return;
  }
  throw new Error("unknown preparation command");
}
// realpath both sides (the automerge-loop.mjs idiom): the bin shim's symlinked
// argv[1] and a direct path both run main(); an import by name does not.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  main().catch((error) => {
    console.error(`review-prepare: ${error.message}`);
    process.exitCode = 1;
  });
