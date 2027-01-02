// The dev `db` keeps its durability (ADR-0056 Provisioning): it holds
// the maintainer's data, and only the throwaway `db-test` beside it switches
// the durability settings off. Nothing else turns red when that switch reaches
// the dev db's service block, so this is a negative pin
// in docs/development/protected-text-pins.md.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Compose resolves YAML merge keys (`<<: *anchor`), so the parse does too.
const services = parse(readFileSync(join(REPO_ROOT, "compose.yaml"), "utf8"), {
  merge: true,
}).services;
// Postgres reads setting names case-insensitively and accepts `-cfsync=off`.
const DURABILITY = /(?:fsync|synchronous_commit|full_page_writes)\b/i;

/** Every string a service hands Postgres at start: command, entrypoint and environment values. */
function startStrings(service) {
  const { command, entrypoint, environment } = services[service] ?? {};
  const env = Array.isArray(environment) ? environment : Object.values(environment ?? {});
  return [command, entrypoint, env]
    .flat(2)
    .filter((value) => value != null)
    .map(String);
}

test("the dev db sets no durability setting, while db-test switches them off", () => {
  assert.ok(services.db, "compose.yaml has no `db` service — the sweep would read nothing");
  assert.deepEqual(
    startStrings("db").filter((value) => DURABILITY.test(value)),
    [],
    "the dev db must keep Postgres's durability defaults",
  );
  // The needle finds what it is looking for in the service that has it, so
  // the empty list above is not a sweep over nothing.
  assert.equal(startStrings("db-test").filter((value) => DURABILITY.test(value)).length, 3);
});
