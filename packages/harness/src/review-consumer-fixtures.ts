// Test-only native transport injection; the production admission/verifier runs unchanged.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture, commit, historyAnswer, historyKey } from "./review-fixtures.ts";
import { GitHubReadError, responseFailure } from "./github-read.ts";
import type { Transport } from "./review-receipt.ts";

type Options = {
  state?: string;
  pr?: number;
  states?: string[];
  head?: string;
};
export function consumerEnv(root: string, options: Options = {}) {
  const preload = join(root, "native-preload.mjs");
  const mock = join(root, "native-transport.mjs");
  const real = new URL("./review-receipt.ts?real", import.meta.url).href;
  writeFileSync(
    mock,
    `import * as real from ${JSON.stringify(real)};
export * from ${JSON.stringify(real)};
import { fixtureTransport } from ${JSON.stringify(new URL("./review-consumer-fixtures.ts", import.meta.url).href)};
export const transport = fixtureTransport;
export const admitReview = (repo, pr, head, t = fixtureTransport(repo, pr)) => real.admitReview(repo, pr, head, t);`,
  );
  writeFileSync(
    preload,
    `import { registerHooks } from 'node:module';
registerHooks({resolve(specifier, context, next) {
  const result = next(specifier, context);
  return result.url === ${JSON.stringify(new URL("./review-receipt.ts", import.meta.url).href)}
    ? {url: ${JSON.stringify(pathToFileURL(mock).href)}, shortCircuit:true} : result;
}});`,
  );
  return {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${preload}`,
    REVIEW_TEST_OPTIONS: JSON.stringify(options),
    REVIEW_TEST_METRICS: join(root, "native-metrics.jsonl"),
    REVIEW_TEST_LOG: join(root, "native.log"),
  };
}
function read(path: string, fallback: unknown = null) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
}
// Every memory a consumer handed a transport in this process, in first-seen order.
const memories: unknown[] = [];
export function fixtureTransport(
  repoName: string,
  pr: number,
  token?: string,
  memory?: unknown,
): Transport {
  if (memory !== undefined && !memories.includes(memory)) memories.push(memory);
  // Which of them this transport reads under: 0 is none (an unconditional read).
  const conditional = memories.indexOf(memory) + 1;
  const f = fixture();
  const options: Options = JSON.parse(process.env.REVIEW_TEST_OPTIONS ?? "{}");
  let head = options.head ?? "a".repeat(40);
  let poll = 1;
  if (process.env.WATCH_TEST_COUNTER) {
    poll = Number(readFileSync(process.env.WATCH_TEST_COUNTER, "utf8"));
    const dir = process.env.WATCH_TEST_DIR ?? "";
    if (pr === Number(process.env.WATCH_TEST_PR ?? 12)) {
      const payload = read(join(dir, `poll-${poll}.json`), read(join(dir, "poll-last.json"))) as {
        headRefOid?: string;
      };
      head = payload?.headRefOid ?? head;
    } else {
      const counter = process.env.WATCH_TEST_LAYERS;
      const index = counter && existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 1;
      const rows = read(
        join(dir, `layers-${index}.txt`),
        read(join(dir, "layers-last.txt"), []),
      ) as { number: number; head?: { sha: string } }[];
      head = rows.find((r) => r.number === pr)?.head?.sha ?? head;
    }
  } else if (process.env.STACK_TEST_DIR) {
    const rows = read(join(process.env.STACK_TEST_DIR, "open-pulls.json"), []) as {
      number: number;
      head?: { sha: string };
    }[];
    head = rows.find((r) => r.number === pr)?.head?.sha ?? String(pr).padStart(40, "0");
  } else if (process.env.LOOP_TEST_DIR) head = String(pr).padStart(40, "0");
  const convert = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value)
        .replaceAll("example/repo", repoName)
        .replaceAll(commit(1), head)
        .replaceAll("Claude Review / PR 7 /", `Claude Review / PR ${pr} /`)
        .replaceAll('"number":7', `"number":${pr}`)
        .replaceAll('"pr":7', `"pr":${pr}`),
    );
  const map = new Map(
    [...f.data].map(([key, value]) => [
      key
        .replaceAll("example/repo", repoName)
        .replaceAll(commit(1), head)
        .replace("/pulls/7", `/pulls/${pr}`),
      convert(value),
    ]),
  );
  const run = map.get(`repos/${repoName}/actions/runs/30`);
  run.status = "completed";
  run.conclusion = "success";
  map.set(`repos/${repoName}/actions/workflows/claude-review.yml`, {
    id: 90,
    path: ".github/workflows/claude-review.yml",
    state: "active",
  });
  const state =
    options.pr === undefined || options.pr === pr
      ? (options.states?.[Math.min(poll - 1, options.states.length - 1)] ?? options.state)
      : undefined;
  if (state === "pending") {
    run.status = "in_progress";
    run.conclusion = null;
  }
  if (state === "failed") run.conclusion = "failure";
  if (state === "cancelled") run.conclusion = "cancelled";
  // `missing`: the protocol history answers zero rows, so `native review run
  // missing` comes from the answer and not from a missing fixture.
  if (state === "missing")
    map.set(f.workflow.replace("example/repo", repoName), { total_count: 0, workflow_runs: [] });
  // The PR merged (or closed) between the consumer's snapshot and this read.
  if (state === "merged" || state === "closed") {
    const pull = map.get(`repos/${repoName}/pulls/${pr}`);
    pull.state = "closed";
    pull.merged = state === "merged";
  }
  // The merge emptied the DCO run's native association; the head commit still
  // resolves to exactly this PR.
  // `landing`: the same emptied association, read before the head commit
  // resolves to the merged PR, and the PR read answers merged from this
  // transport's fourth read on — after the admission's own three.
  if (state === "unassociated" || state === "landing") {
    for (const [key, value] of map)
      if (
        /\/actions\/runs\/\d+(\/attempts\/\d+)?$/.test(key) &&
        value.path === ".github/workflows/dco.yml"
      )
        value.pull_requests = [];
    map.set(
      `repos/${repoName}/commits/${head}/pulls?per_page=100&page=1`,
      state === "landing" ? [] : [{ number: pr }],
    );
  }
  // `base`: the receipt names another base, and GitHub answers its compare.
  if (state === "base")
    map.set(`repos/${repoName}/compare/${commit(9)}...${head}`, {
      merge_base_commit: { sha: commit(3) },
    });
  let pullReads = 0;
  const record = (kind: string, path: string) => {
    if (process.env.WATCH_TEST_SEQUENCE) appendFileSync(process.env.WATCH_TEST_SEQUENCE, "read\n");
    if (process.env.REVIEW_TEST_METRICS)
      appendFileSync(
        process.env.REVIEW_TEST_METRICS,
        `${JSON.stringify({ pr, kind, path, ...(conditional ? { conditional } : {}) })}\n`,
      );
  };
  return {
    api(path) {
      record("json", path);
      if (
        state === "quota" ||
        (state === "quota-final" && process.argv[1]?.endsWith("/automerge-stack.mjs"))
      ) {
        if (process.env.WATCH_TEST_SEQUENCE)
          appendFileSync(process.env.WATCH_TEST_SEQUENCE, "injected-response\n");
        throw new GitHubReadError(responseFailure(429, [], Buffer.alloc(0), "github.com"));
      }
      appendFileSync(process.env.REVIEW_TEST_LOG ?? "", `${path} token=${token ?? "ambient"}\n`);
      // The pull request read alone fails: `unavailable` as GitHub once answered
      // it (503, a 20-byte text body, Retry-After of 2 seconds, quota
      // remaining), `notfound` as a pull request the token cannot reach.
      // `unavailable-final` fails it for the stack driver alone — the
      // `quota-final` shape.
      const unavailable =
        state === "unavailable" ||
        (state === "unavailable-final" && process.argv[1]?.endsWith("/automerge-stack.mjs"));
      if (path === `repos/${repoName}/pulls/${pr}` && unavailable)
        throw new GitHubReadError(
          responseFailure(
            503,
            ["Retry-After", "2", "X-Ratelimit-Remaining", "4173"],
            Buffer.from("Service Unavailable\n"),
            "github.com",
            Date.now(),
            false,
            path,
          ),
        );
      if (path === `repos/${repoName}/pulls/${pr}` && state === "notfound")
        throw new GitHubReadError(
          responseFailure(
            404,
            [],
            Buffer.from('{"message":"Not Found"}'),
            "github.com",
            Date.now(),
            false,
            path,
          ),
        );
      if (state === "landing" && path === `repos/${repoName}/pulls/${pr}` && ++pullReads === 4) {
        const pull = map.get(path);
        pull.state = "closed";
        pull.merged = true;
      }
      const key = historyKey(path);
      if (!map.has(key)) throw new Error(`missing native fixture ${key}`);
      return historyAnswer(path, structuredClone(map.get(key)));
    },
    diff: (identity) => {
      record("diff", `${identity.base.sha}...${identity.head.sha}`);
      return f.t.diff();
    },
    async download(id) {
      record("download", String(id));
      const receipt = convert(await f.t.download(id));
      if (state === "changes") receipt.verdict = "CHANGES_REQUESTED";
      if (state === "base") receipt.identity.base.sha = commit(9);
      // `retargeted`: the receipt was taken under another base branch, so the
      // run succeeded and left no receipt that this pull request can use.
      if (state === "retargeted") receipt.identity.base.ref = "feature/previous-base";
      return receipt;
    },
    mutate() {
      throw new Error("consumer attempted native mutation");
    },
  };
}
