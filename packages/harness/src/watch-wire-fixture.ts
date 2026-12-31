// Scenario files retain their historical projected form; only this stub emits wire bodies.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const env = process.env;
const dir = env.WATCH_TEST_DIR ?? "";
const args = process.argv.slice(2);
const call = args.join(" ");
appendFileSync(env.WATCH_TEST_LOG ?? "", `${call}\n`);
if (env.WATCH_TEST_SEQUENCE) appendFileSync(env.WATCH_TEST_SEQUENCE, "read\n");
const path = args[1] ?? "";
const page = Number(new URL(`https://fixture/${path}`).searchParams.get("page") ?? 1);
const own = call.includes("query WatchSnapshot");
const offset = (key: string) =>
  Number(args.find((arg) => arg.startsWith(`${key}Cursor=`))?.split("=")[1] ?? 0);
const cursor = [offset("labels"), offset("contexts")].filter((n) => n > 0);
function counter(key: string, advance = true) {
  const file = env[key] ?? "";
  const prior = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  if (advance) writeFileSync(file, String(prior + 1));
  return prior + Number(advance);
}
// A GET carries a validator of its body, and answers the same validator sent
// back as gh reports a 304: the headers, no body, exit 1.
function respond(raw: string) {
  const etag = `W/"${createHash("sha256").update(raw).digest("hex")}"`;
  if (path !== "graphql" && args.includes(`If-None-Match: ${etag}`)) {
    process.stdout.write(`HTTP/2.0 304 Not Modified\nEtag: ${etag}\r\n\r\n`);
    process.exitCode = 1;
  } else
    process.stdout.write(
      `HTTP/2.0 200 OK\n${path === "graphql" ? "" : `Etag: ${etag}\r\n`}Content-Type: application/json\r\n\r\n${raw}`,
    );
}
let prefix: string;
let fallback: string;
if (own) {
  const n = counter("WATCH_TEST_COUNTER", cursor.length === 0);
  prefix = `poll-${n}`;
  fallback = "poll-last";
} else if (path === "graphql") {
  const n = counter("WATCH_TEST_ROLLUPS");
  prefix = `rollups-${n}`;
  fallback = "rollups-last";
} else if (path.includes("actions/runs")) {
  const n = counter("WATCH_TEST_RUNS", page === 1);
  prefix = `runs-${n}`;
  fallback = "runs-last";
} else if (/\/pulls\/\d+\/commits\?/.test(path)) {
  // The watched pull request's commits, read before a line that asks for a merge.
  const n = counter("WATCH_TEST_COMMITS");
  prefix = `commits-${n}`;
  fallback = "commits-last";
} else if (path.includes("pulls?state=open&head=")) {
  // The membership read: the open list filtered to the watched head branch.
  prefix = "member";
  fallback = "member";
} else if (path.includes("pulls?state=open")) {
  const n = counter("WATCH_TEST_LAYERS", page === 1);
  prefix = `layers-${n}`;
  fallback = "layers-last";
} else {
  // Only `main` carries a ruleset: any other branch answers `[]`, as a feature
  // branch does for real, so a watcher reading the wrong branch's rules gets an
  // empty set instead of the fixture's.
  prefix = path.endsWith("rules/branches/main")
    ? "rules"
    : path.includes("rules/branches/")
      ? "norules"
      : "stack";
  fallback = prefix;
}
const base = prefix.split("-")[0];
const override = join(dir, `${base}-page-${own ? Math.max(0, ...cursor) / 100 + 1 : page}.http`);
if (existsSync(override)) {
  if (env.WATCH_TEST_SEQUENCE) appendFileSync(env.WATCH_TEST_SEQUENCE, "injected-response\n");
  process.stdout.write(readFileSync(override));
  process.exit(0);
}
const singleBody = ["stack", "member", "rules", "norules", "commits"].includes(base ?? "");
const suffix = own || singleBody ? ".json" : ".txt";
if (
  existsSync(join(dir, `${prefix}.fail`)) ||
  (!existsSync(join(dir, prefix + suffix)) && existsSync(join(dir, `${fallback}.fail`))) ||
  (base !== "poll" && existsSync(join(dir, `${base}.fail`)))
)
  process.exit(1);
const file = [prefix, fallback].map((name) => join(dir, name + suffix)).find(existsSync);
let raw = file
  ? readFileSync(file, "utf8")
  : base === "layers" || base === "rules" || base === "norules"
    ? "[]"
    : base === "stack"
      ? // A pull request in no stack still has a base branch, and the watcher
        // reads its required contexts off it. The single read carries no
        // `stack` key (measured, ADR-0150), only the head label the
        // membership read filters on.
        '{"base":{"ref":"main"},"head":{"label":"acme:feature/watched"}}'
      : base === "member"
        ? // The watched pull request's own row, in no stack.
          JSON.stringify([{ number: Number(env.WATCH_TEST_PR ?? 12) }])
        : base === "commits"
          ? // One commit with a plain message: a watch that says nothing about
            // commits watches a pull request no rail refuses for them.
            JSON.stringify([{ sha: "c".repeat(40), commit: { message: "feat: a plain change" } }])
          : "invalid";
// A scenario row keeps the node id that it names, so that a scenario can write
// the same status again under a new one; every other row is numbered.
const wireNode = (row: unknown, i: number) =>
  row && typeof row === "object"
    ? {
        ...row,
        id: "id" in row && typeof row.id === "string" ? row.id : `node-${i}`,
        checkSuite: {
          workflowRun: { workflow: { name: "workflowName" in row ? row.workflowName : null } },
        },
      }
    : row;
try {
  let value = JSON.parse("null");
  if (own || path === "graphql" || singleBody) value = JSON.parse(raw);
  else {
    let pages = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    if (pages.length === 1 && Array.isArray(pages[0]) && pages[0].length > 100) {
      const all = pages[0];
      pages = Array.from({ length: Math.ceil(all.length / 100) }, (_, i) =>
        all.slice(i * 100, i * 100 + 100),
      );
    }
    // Short intermediate pages remain malformed instead of hiding their trailing data.
    if (
      pages.length > 1 &&
      pages.slice(0, -1).some((rows) => !Array.isArray(rows) || rows.length !== 100)
    )
      throw new Error();
    value = pages[page - 1] ?? [];
    if (base === "runs" && Array.isArray(value))
      value = { total_count: pages.flat().length, workflow_runs: value };
  }
  if (own && value && typeof value === "object" && !Array.isArray(value)) {
    const connection = (nodes: unknown, offset: number) =>
      Array.isArray(nodes)
        ? {
            totalCount: nodes.length,
            nodes: nodes.slice(offset, offset + 100).map((node, i) => wireNode(node, offset + i)),
            pageInfo: { hasNextPage: offset + 100 < nodes.length, endCursor: String(offset + 100) },
          }
        : nodes;
    const rollup =
      value.statusCheckRollup === null
        ? null
        : { contexts: connection(value.statusCheckRollup, offset("contexts")) };
    value = {
      data: {
        repository: {
          pullRequest: {
            ...value,
            labels: connection(value.labels, offset("labels")),
            commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
          },
        },
      },
    };
  } else if (path === "graphql" && Array.isArray(value)) {
    value = {
      data: {
        repository: Object.fromEntries(
          value.map((entry, i) => [
            `l${i}`,
            {
              number: entry?.pr,
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          totalCount: entry?.total,
                          nodes: Array.isArray(entry?.rows)
                            ? entry.rows.map(wireNode)
                            : entry?.rows,
                        },
                      },
                    },
                  },
                ],
              },
            },
          ]),
        ),
      },
    };
  }
  raw = JSON.stringify(value);
} catch {
  /* Preserve malformed scenarios at the raw boundary. */
}
respond(raw);
