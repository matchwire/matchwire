import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(DOCS, "..", "..");
const CONTRACTS = join(REPO, "packages", "mcp", "contracts", "tools");

const page = readFileSync(join(DOCS, "content", "docs", "en", "person-webhooks.mdx"), "utf8");

const toolNames = new Set(
  readdirSync(CONTRACTS)
    .filter((f) => /\.v\d+\.json$/.test(f))
    .map((f) => f.replace(/\.v\d+\.json$/, "")),
);

/** The candidate-receivable kinds, via the committed person-webhook filter contract. */
function subscribableKinds() {
  const contract = JSON.parse(
    readFileSync(join(CONTRACTS, "create_person_webhook_endpoint.v2.json"), "utf8"),
  );
  const kinds = contract.inputSchema?.properties?.kinds?.items?.enum;
  assert.ok(Array.isArray(kinds) && kinds.length > 0, "kinds enum missing from contract");
  return kinds;
}

/** Extract one named numeric constant from a source file, or fail loudly. */
function sourceConstant(relPath, name) {
  const source = readFileSync(join(REPO, relPath), "utf8");
  const match = source.match(new RegExp(`${name} = ([\\d_]+)`));
  assert.ok(match, `${name} not found in ${relPath}`);
  return Number(match[1].replaceAll("_", ""));
}

/** The page's one fenced JSON example (the payload) — non-empty by assertion. */
function payloadExample() {
  const match = page.match(/```json\n([\s\S]*?)```/);
  assert.ok(match, "the payload example block is missing");
  const body = match[1];
  assert.ok(body.includes('"deliveryId"'), "the example is not the payload");
  return body;
}

test("retry budget: the page's attempt count equals DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS", () => {
  const stated = page.match(/up to \*\*(\d+) attempts\*\*/);
  assert.ok(stated, 'the page must state "up to **N attempts**"');
  assert.equal(
    Number(stated[1]),
    sourceConstant("packages/schema/src/queue.ts", "DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS"),
  );
});

test("attempt timeout: the page's seconds equal DELIVER_PERSON_WEBHOOK_TIMEOUT_MS", () => {
  const stated = page.match(/times out after \*\*(\d+)\s+seconds\*\*/);
  assert.ok(stated, 'the page must state "times out after **N seconds**"');
  assert.equal(
    Number(stated[1]) * 1000,
    sourceConstant(
      "packages/jobs/src/deliver-person-webhook.ts",
      "DELIVER_PERSON_WEBHOOK_TIMEOUT_MS",
    ),
  );
});

test("auto-disable threshold: the page's failure count equals WEBHOOK_AUTO_DISABLE_THRESHOLD", () => {
  const stated = page.match(/after \*\*(\d+) consecutive permanent failures\*\*/);
  assert.ok(stated, 'the page must state "after **N consecutive permanent failures**"');
  assert.equal(
    Number(stated[1]),
    sourceConstant("packages/db/src/webhook-transport.ts", "WEBHOOK_AUTO_DISABLE_THRESHOLD"),
  );
});

test("secret prefix: page and minting source share the mw_whsec_ literal", () => {
  assert.ok(page.includes("`mw_whsec_*`"), "the page must name the secret prefix");
  const minting = readFileSync(
    join(REPO, "packages", "db", "src", "person-webhook-endpoints.ts"),
    "utf8",
  );
  assert.ok(
    minting.includes("`mw_whsec_${"),
    "person-webhook-endpoints.ts no longer mints the mw_whsec_ prefix the page documents",
  );
});

test("payload version: the page pins PERSON_WEBHOOK_EVENT_VERSION verbatim", () => {
  const source = readFileSync(join(REPO, "packages", "schema", "src", "webhook.ts"), "utf8");
  const version = source.match(/PERSON_WEBHOOK_EVENT_VERSION = "([^"]+)"/);
  assert.ok(version, "PERSON_WEBHOOK_EVENT_VERSION not found in packages/schema/src/webhook.ts");
  assert.ok(
    page.includes(`\`schemaVersion\` \`${version[1]}\``),
    `the page must state the payload version ${version[1]}`,
  );
  assert.ok(
    payloadExample().includes(`"schemaVersion": "${version[1]}"`),
    "the example payload must carry the same version",
  );
});

test("the payload difference is explicit: no jobId in the example, and the absence is stated", () => {
  const example = payloadExample();
  assert.ok(!example.includes("jobId"), "the person-axis example payload must carry no jobId");
  assert.ok(example.includes('"recipientToken"'), "the example must carry recipientToken");
  assert.match(
    page,
    /There is no `jobId` field/,
    "the page must state the jobId absence explicitly",
  );
});

test("the subscribable-kind COUNT equals the contract enum (the ats-integration prose pin shape)", () => {
  const stated = page.match(/currently (\d+) kinds/);
  assert.ok(stated, 'the page must state "currently N kinds"');
  assert.equal(Number(stated[1]), subscribableKinds().length);
});

test("staleness: the delivery contract names both ahead-of-time kinds, still subscribable, and the read to make first", () => {
  const item = page.match(/\n- \*\*An event can be stale on arrival\.\*\*([\s\S]*?)(?=\n- |\n\n)/);
  assert.ok(item, 'the delivery contract must carry the "stale on arrival" item');
  const kinds = new Set(subscribableKinds());
  for (const kind of ["interview_reminder", "interview_slot_response_nudge"]) {
    assert.ok(item[1].includes(`\`${kind}\``), `the staleness item no longer names: ${kind}`);
    assert.ok(kinds.has(kind), `no longer a candidate-receivable kind: ${kind}`);
  }
  assert.ok(item[1].includes("`get_selection`"), "the staleness item must name the read");
  assert.ok(toolNames.has("get_selection"), "tool no longer on the surface: get_selection");
});

test("every underscore code token resolves to a tool, a kind, or the known-token allowlist", () => {
  const kinds = new Set(subscribableKinds());
  // Non-tool vocabulary the page legitimately names: the scope refusal
  // reason of a connection lacking the write scope.
  const allowed = new Set(["insufficient_scope"]);
  const offenders = [];
  for (const match of page.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]*)+)`/g)) {
    const token = match[1];
    if (toolNames.has(token) || kinds.has(token) || allowed.has(token)) continue;
    offenders.push(token);
  }
  assert.deepEqual(offenders, [], `unresolved snake_case code tokens: ${offenders.join(", ")}`);
});

test("all six management tools are named and still exist on the MCP surface", () => {
  for (const name of [
    "create_person_webhook_endpoint",
    "list_person_webhook_endpoints",
    "update_person_webhook_endpoint",
    "rotate_person_webhook_endpoint_secret",
    "delete_person_webhook_endpoint",
    "list_person_webhook_deliveries",
  ]) {
    assert.ok(toolNames.has(name), `tool no longer on the surface: ${name}`);
    assert.ok(page.includes(`\`${name}\``), `the page no longer mentions: ${name}`);
  }
});
