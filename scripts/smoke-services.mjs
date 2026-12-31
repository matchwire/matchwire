// Which deployment service does each name select? `node scripts/smoke-services.mjs
// <name>…` reads `PROD_SERVICE_ID_<NAME>` from its environment for each name and
// prints `name=id` pairs on one line, in argument order (ADR-0035). The release
// workflow hands it the secrets of its deployment environment, so no ID is in
// source. An unset secret is an empty string, and a loop over an empty list
// would pass without looking at any service: every problem here is exit 2 and
// one `::error::` line that names the variable and never repeats its value.
// Node built-ins only, because the job that runs it skips installation.
import process from "node:process";
import { fileURLToPath } from "node:url";

const NAME = /^[a-z0-9]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The environment variable that holds the ID of the service `name`. */
export function variableOf(name) {
  return `PROD_SERVICE_ID_${name.toUpperCase()}`;
}

/**
 * The `name=id` line for `names`, or every problem that prevents it.
 *
 * @param {string[]} names Service names, in the order the caller loops over.
 * @param {Record<string, string | undefined>} env Where the IDs are read from.
 * @returns {{ line: string } | { problems: string[] }}
 */
export function resolveServices(names, env) {
  if (names.length === 0) {
    return { problems: ["no service name was given (usage: smoke-services.mjs <name>…)"] };
  }
  const problems = [];
  const seen = new Set();
  const holders = new Map();
  const pairs = [];
  names.forEach((name, index) => {
    if (!NAME.test(name)) {
      // A malformed argument is not echoed: it may be a value pasted by mistake.
      problems.push(`argument ${index + 1} is not a service name of lowercase letters and digits`);
      return;
    }
    if (seen.has(name)) {
      problems.push(`the service name '${name}' is given more than once`);
      return;
    }
    seen.add(name);
    const variable = variableOf(name);
    const id = env[variable];
    if (id === undefined || id === "") {
      problems.push(`${variable} is not set as a secret of the deployment environment`);
      return;
    }
    if (!UUID.test(id)) {
      problems.push(`${variable} is not a lowercase UUID`);
      return;
    }
    const holder = holders.get(id);
    if (holder !== undefined) {
      problems.push(`${variable} holds the same ID as ${holder}`);
      return;
    }
    holders.set(id, variable);
    pairs.push(`${name}=${id}`);
  });
  return problems.length > 0 ? { problems } : { line: pairs.join(" ") };
}

/** The CLI: 0 with the line on stdout, 2 with one `::error::` line per problem. */
export function main({ argv, env, log = console.log, error = console.error }) {
  const result = resolveServices(argv, env);
  if ("problems" in result) {
    for (const problem of result.problems) {
      error(`::error::smoke-services: ${problem} — no service was selected.`);
    }
    return 2;
  }
  log(result.line);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main({ argv: process.argv.slice(2), env: process.env }));
}
