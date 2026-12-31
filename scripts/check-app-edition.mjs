// Which edition is the running app? `node scripts/check-app-edition.mjs
// <web url> --expect ee|community [--backend <url>]` reads `/api/health` (and
// `/health` on the backend when given) and answers with an exit code: 0 the
// expected edition, 1 another edition, 2 an endpoint that cannot be read.
//
// Two readers: `verify` runs it before walking an EE unit's acceptance
// criteria, because a community app cannot prove an EE criterion and the
// report must not say it did; a deployment smoke runs it with `--backend`
// to confirm which build answers. URLs are arguments only, never read from
// the environment, so the same line serves a local checkout and a remote
// origin.
import process from "node:process";
import { fileURLToPath } from "node:url";

export const EDITIONS = ["ee", "community"];

function parseArgs(argv) {
  const [web, ...rest] = argv;
  const options = { web, expect: undefined, backend: undefined };
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (flag === "--expect" && EDITIONS.includes(value)) options.expect = value;
    else if (flag === "--backend" && typeof value === "string") options.backend = value;
    else return null;
  }
  if (!web || !options.expect) return null;
  return options;
}

/** `{ edition, body }` from a health URL, or `{ error }` when it cannot be read as health JSON. */
export async function readEdition(url, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return { error: `${url} answered ${response.status} with a non-JSON body` };
    }
    if (typeof body?.edition !== "string") {
      return { error: `${url} answered ${response.status} without an edition field` };
    }
    return { edition: body.edition, body: text.trim() };
  } catch (error) {
    return { error: `${url} could not be read — ${error.message}` };
  }
}

/** Check every (name, url) pair against `expect`; returns `{ status, lines }`. */
export async function checkAppEdition(targets, expect, options = {}) {
  let status = 0;
  const lines = [];
  for (const [name, url] of targets) {
    const read = await readEdition(url, options);
    if (read.error) {
      status = Math.max(status, 2);
      lines.push(`${name}: ${read.error}`);
      continue;
    }
    if (read.edition !== expect) {
      status = Math.max(status, 1);
      lines.push(
        `${name}: expected edition ${expect}, actual ${read.edition} — \`just ee-dev <private checkout>\` for ee, \`just ee-off\` for community`,
      );
      continue;
    }
    lines.push(`${name}: ${read.body}`);
  }
  return { status, lines };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options === null) {
    process.stderr.write(
      "usage: node scripts/check-app-edition.mjs <web url> --expect ee|community [--backend <url>]\n",
    );
    return 2;
  }
  const base = (url) => url.replace(/\/+$/, "");
  const targets = [["web", `${base(options.web)}/api/health`]];
  if (options.backend) targets.push(["backend", `${base(options.backend)}/health`]);
  const { status, lines } = await checkAppEdition(targets, options.expect);
  for (const line of lines) (status === 0 ? process.stdout : process.stderr).write(`${line}\n`);
  return status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await main(process.argv.slice(2)));
}
