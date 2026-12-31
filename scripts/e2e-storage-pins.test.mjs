import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const E2E_DIR = join(REPO_ROOT, "apps/web-e2e");
const HELPER = join(E2E_DIR, "helpers/storage.ts");
const STORAGE_SRC = join(REPO_ROOT, "packages/storage/src/s3.ts");
const E2E_CONFIG = join(E2E_DIR, "playwright.config.ts");
const VRT_CONFIG = join(E2E_DIR, "playwright.vrt.config.ts");
const COMPOSE = join(REPO_ROOT, "compose.yaml");
const ENV_EXAMPLE = join(REPO_ROOT, ".env.example");

const UNSET = "E2E_STORAGE_UNSET";
const CONFIGURED = "VRT_STORAGE_S3";
/** The compose service the pin and `.env.example` both address. */
const OBJECT_STORE = "objectstore";
/** The VRT pin must point at this machine — never at a real bucket. */
const LOOPBACK_ENDPOINT = /^"http:\/\/(localhost|127\.0\.0\.1):\d+"$/;

const read = (path) => readFileSync(path, "utf8");
// Comment-free view of a source, so every assertion below is about code:
// block comments first (a spread quoted inside `/* … */` must not count as
// a pin), then line comments.
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[^\n"'`]*\/\/.*$/gm, "");

/**
 * The keys that actually gate the feature, read from packages/storage rather
 * than restated here — a fourth required key must not be able to appear
 * there while the pins keep covering three.
 */
export function requiredStorageKeys(storageSource) {
  const list = code(storageSource).match(/const REQUIRED_ENV = \[([\s\S]*?)\] as const;/)?.[1];
  assert.ok(list, "packages/storage/src/s3.ts must keep a `REQUIRED_ENV` array literal");
  const keys = [...list.matchAll(/"(\w+)"/g)].map(([, key]) => key);
  assert.ok(keys.length > 0, "REQUIRED_ENV must name at least one variable");
  return keys;
}

/** `[key, valueLiteral]` pairs of one exported `as const` object in helpers/storage.ts. */
export function pinEntries(helperSource, name) {
  const body = code(helperSource).match(
    new RegExp(`export const ${name} = \\{([\\s\\S]*?)\\} as const;`),
  )?.[1];
  assert.ok(body, `helpers/storage.ts must export an \`${name}\` object literal`);
  return [...body.matchAll(/^\s*(\w+):\s*(.*?),\s*$/gm)].map(([, key, value]) => [key, value]);
}

/**
 * The webServer section of a Playwright config, split into one chunk per
 * lane. `command` is required on every entry, so it is a reliable lane
 * delimiter — unlike the optional properties a new lane may simply omit.
 */
export function webServerLanes(source) {
  const section = source.slice(source.indexOf("webServer:"));
  assert.ok(section.startsWith("webServer:"), "the config must declare a webServer");
  const lanes = section.split(/^\s*command:/m).slice(1);
  assert.ok(lanes.length > 0, "the webServer section must contain at least one `command:` entry");
  return lanes;
}

/**
 * Findings for one config against its posture: every lane spreads `pin`,
 * no lane spreads `foreign`, the pin is imported from helpers/storage and
 * neither definition is re-declared locally. Empty = green.
 */
export function configFindings(source, relative, { pin, foreign }) {
  const findings = [];
  const lanes = webServerLanes(source);
  lanes.forEach((lane, index) => {
    const where = `${relative}: webServer lane ${index + 1} of ${lanes.length}`;
    if (!new RegExp(`\\.\\.\\.${pin},`).test(lane)) {
      findings.push(
        `${where} must spread ...${pin} — a lane without its config's pin inherits the machine's .env posture`,
      );
    }
    if (new RegExp(`\\.\\.\\.${foreign}\\b`).test(lane)) {
      findings.push(
        `${where} spreads ...${foreign} — that is the OTHER config's posture (docs/decisions/0125)`,
      );
    }
  });
  if (!new RegExp(`import \\{ ${pin} \\} from "\\./helpers/storage(\\.ts)?";`).test(source)) {
    findings.push(
      `${relative} must import ${pin} from helpers/storage — a local copy is how configs drift apart`,
    );
  }
  for (const name of [UNSET, CONFIGURED]) {
    if (new RegExp(`const ${name}\\b`).test(source)) {
      findings.push(`${relative} must not redefine ${name} locally`);
    }
  }
  return findings;
}

/** Findings over the whole contract: the two pins' shapes plus both configs. Empty = green. */
export function storagePinFindings({ helper, storage, e2eConfig, vrtConfig }) {
  const findings = [];
  const required = [...requiredStorageKeys(storage)].sort();

  const unset = pinEntries(helper, UNSET);
  const coveredKeysJson = JSON.stringify(unset.map(([key]) => key).sort());
  if (coveredKeysJson !== JSON.stringify(required)) {
    findings.push(
      `${UNSET} must cover every key packages/storage requires to consider storage configured — no more, no fewer`,
    );
  }
  for (const [key, value] of unset) {
    if (value !== '""')
      findings.push(`${UNSET}.${key} must be pinned EMPTY — empty reads as unset, unlike a stub`);
  }

  const configured = new Map(pinEntries(helper, CONFIGURED));
  for (const key of required) {
    const value = configured.get(key);
    if (value === undefined)
      findings.push(`${CONFIGURED} must pin ${key} — packages/storage gates on it`);
    else if (value === '""')
      findings.push(`${CONFIGURED}.${key} must be NON-empty — an empty value reads as unset`);
  }
  const endpoint = configured.get("S3_ENDPOINT");
  if (endpoint === undefined || !LOOPBACK_ENDPOINT.test(endpoint)) {
    findings.push(
      `${CONFIGURED}.S3_ENDPOINT must be a loopback http URL (this machine's object store) — the VRT lane must never reach a real bucket`,
    );
  }

  findings.push(
    ...configFindings(code(e2eConfig), "apps/web-e2e/playwright.config.ts", {
      pin: UNSET,
      foreign: CONFIGURED,
    }),
    ...configFindings(code(vrtConfig), "apps/web-e2e/playwright.vrt.config.ts", {
      pin: CONFIGURED,
      foreign: UNSET,
    }),
  );
  return findings;
}

/**
 * The pin's port must be the host port mapped onto the object store's S3 API,
 * and the port `.env.example` recommends.
 *
 * The host port and the container port are different numbers — compose maps host
 * 9000 onto the S3 API's 8333 — and `LOOPBACK_ENDPOINT` above reads the HOST,
 * never which port on it, so a pin moved to the container's port would stay
 * green here and fail only in the VRT lane's CI run.
 *
 * The container port is not restated here. It is read from every place the
 * compose document addresses the store from INSIDE its own network, which the
 * network alias makes recognisable without knowing which service wrote it:
 * `http://<service>:<port>`. Those are collected from the document's text
 * rather than its tree on purpose — they appear in a mapping (the
 * observability services' environment), and inside a shell one-liner (the
 * bucket initializer's entrypoint), and an `environment:` block is equally
 * valid as a list, so a tree walk would have to know all three shapes to
 * see what one URL shape already names. They must agree: two of them naming
 * different ports is the drift this is here to catch, not an input to guess
 * from. The ports list, where shape IS the meaning, stays the parser's
 * (ADR-0190) in short form or long.
 *
 * Deliberately NOT accepted: a port RANGE (`"9000-9001:8333-8334"`) reads as
 * publishing nothing and is red. Nothing in this stack publishes a range, and
 * a guard that quietly understood one would have to decide which port of it
 * the pin may name. Empty = green.
 */
export function portBindingFindings({ helper, compose, example }) {
  const findings = [];
  const endpoint = new Map(pinEntries(helper, CONFIGURED)).get("S3_ENDPOINT") ?? "";
  // No trailing slash: `LOOPBACK_ENDPOINT` already refuses one, so accepting
  // it here would be a tolerance the contract never reaches.
  const port = /:(\d+)"$/.exec(endpoint)?.[1];
  if (port === undefined) {
    findings.push(
      `${CONFIGURED}.S3_ENDPOINT must name an explicit port — got ${endpoint || "nothing"}`,
    );
    return findings;
  }
  const service = parse(compose)?.services?.[OBJECT_STORE];
  if (service === undefined) {
    findings.push(
      `compose.yaml must keep a \`${OBJECT_STORE}\` service — the pin and .env.example address it by the port it publishes`,
    );
    return findings;
  }
  const inNetwork = [
    ...new Set(
      [...compose.matchAll(new RegExp(`http://${OBJECT_STORE}:(\\d+)`, "g"))].map(([, p]) => p),
    ),
  ];
  if (inNetwork.length === 0) {
    findings.push(
      `compose.yaml must address the store as http://${OBJECT_STORE}:<port> somewhere inside its own network — this contract reads the S3 API's container port from there`,
    );
    return findings;
  }
  if (inNetwork.length > 1) {
    findings.push(
      `compose.yaml names more than one port for http://${OBJECT_STORE} (${inNetwork.join(", ")}) — the in-network callers disagree about where the S3 API is`,
    );
    return findings;
  }
  const [apiPort] = inNetwork;
  // Short form puts the HOST port second-last ("9000:8333", "127.0.0.1:9000:8333",
  // "9000:8333/tcp"); long form names both fields instead. Only `/tcp` is
  // stripped: a `/udp` publish does not carry the S3 API's HTTP at all.
  const short = (entry) =>
    String(entry)
      .replace(/\/tcp$/, "")
      .split(":");
  const isObject = (entry) => typeof entry === "object" && entry !== null;
  const mapped = (service.ports ?? [])
    .filter((entry) =>
      isObject(entry) ? String(entry.target) === apiPort : short(entry).at(-1) === apiPort,
    )
    .map((entry) => (isObject(entry) ? String(entry.published) : short(entry).at(-2)));
  if (!mapped.includes(port)) {
    findings.push(
      `compose.yaml's ${OBJECT_STORE} must publish host port ${port} onto container port ${apiPort} (the S3 API) — ${CONFIGURED}.S3_ENDPOINT names ${port}, and it published ${mapped.join(", ") || "nothing"} there`,
    );
  }
  // The line stays COMMENTED: `.env.example` is what `just install` copies to
  // `.env` (ADR-0125), so an uncommented value is a default every operator
  // inherits rather than a recommendation. Either loopback spelling and a
  // trailing slash are fine — `LOOPBACK_ENDPOINT` accepts both spellings, so
  // demanding one here would be a red for the wrong reason.
  if (
    !new RegExp(`^#\\s*S3_ENDPOINT=http://(?:localhost|127\\.0\\.0\\.1):${port}/?\\s*$`, "m").test(
      example,
    )
  ) {
    findings.push(
      `.env.example must recommend port ${port} for S3_ENDPOINT, as a COMMENTED line — an operator copying it gets a store the VRT lane cannot share`,
    );
  }
  return findings;
}

const real = () => ({
  helper: read(HELPER),
  storage: read(STORAGE_SRC),
  e2eConfig: read(E2E_CONFIG),
  vrtConfig: read(VRT_CONFIG),
  compose: read(COMPOSE),
  example: read(ENV_EXAMPLE),
});

/** Replace the Nth occurrence (1-based) of `from` with `to`, asserting it exists. */
function replaceNth(source, from, to, nth = 1) {
  let index = -1;
  for (let i = 0; i < nth; i += 1) {
    index = source.indexOf(from, index + 1);
    assert.notEqual(index, -1, `fixture: occurrence ${nth} of ${JSON.stringify(from)} must exist`);
  }
  return source.slice(0, index) + to + source.slice(index + from.length);
}

test("each config carries its own posture on every webServer lane, from the shared definition", () => {
  assert.deepEqual(storagePinFindings(real()), []);
});

test("both configs have at least two lanes, so a per-lane check is not vacuous", () => {
  const { e2eConfig, vrtConfig } = real();
  assert.ok(webServerLanes(code(e2eConfig)).length >= 2);
  assert.ok(webServerLanes(code(vrtConfig)).length >= 2);
});

test("an e2e lane carrying the configured pin is red (the storage-unset faces would flip)", () => {
  const input = real();
  const e2eConfig = replaceNth(input.e2eConfig, `...${UNSET},`, `...${CONFIGURED},`, 2);
  const findings = storagePinFindings({ ...input, e2eConfig });
  assert.ok(
    findings.some((f) =>
      /playwright\.config\.ts: webServer lane 2 of \d+ must spread \.\.\.E2E_STORAGE_UNSET/.test(f),
    ),
    findings.join("\n"),
  );
  assert.ok(
    findings.some((f) =>
      /playwright\.config\.ts: webServer lane 2 of \d+ spreads \.\.\.VRT_STORAGE_S3/.test(f),
    ),
    findings.join("\n"),
  );
});

test("a VRT lane carrying the empty pin is red (the configured faces would flip)", () => {
  const input = real();
  const vrtConfig = replaceNth(input.vrtConfig, `...${CONFIGURED},`, `...${UNSET},`, 1);
  const findings = storagePinFindings({ ...input, vrtConfig });
  assert.ok(
    findings.some((f) =>
      /playwright\.vrt\.config\.ts: webServer lane 1 of \d+ must spread \.\.\.VRT_STORAGE_S3/.test(
        f,
      ),
    ),
    findings.join("\n"),
  );
  assert.ok(
    findings.some((f) =>
      /playwright\.vrt\.config\.ts: webServer lane 1 of \d+ spreads \.\.\.E2E_STORAGE_UNSET/.test(
        f,
      ),
    ),
    findings.join("\n"),
  );
});

test("a lane whose only spread sits inside a block comment is red — prose never pins", () => {
  const input = real();
  const vrtConfig = replaceNth(input.vrtConfig, `...${CONFIGURED},`, `/* ...${CONFIGURED}, */`, 2);
  const findings = storagePinFindings({ ...input, vrtConfig });
  assert.ok(
    findings.some((f) =>
      /playwright\.vrt\.config\.ts: webServer lane 2 of \d+ must spread/.test(f),
    ),
    findings.join("\n"),
  );
});

test("a configured pin that points off this machine, or leaves a gating key empty, is red", () => {
  const input = real();
  const remote = input.helper.replace(
    /S3_ENDPOINT: "http:\/\/localhost:\d+"/,
    'S3_ENDPOINT: "https://s3.example.com"',
  );
  assert.notEqual(remote, input.helper, "fixture: the endpoint line must exist");
  assert.ok(storagePinFindings({ ...input, helper: remote }).some((f) => /loopback/.test(f)));
  const empty = input.helper.replace(/(S3_SECRET_ACCESS_KEY: )"miniosecret"/, '$1""');
  assert.notEqual(empty, input.helper, "fixture: the secret line must exist");
  assert.ok(
    storagePinFindings({ ...input, helper: empty }).some((f) =>
      /VRT_STORAGE_S3\.S3_SECRET_ACCESS_KEY must be NON-empty/.test(f),
    ),
  );
});

test("a config that redefines a pin locally is red", () => {
  const input = real();
  const vrtConfig = `${input.vrtConfig}\nconst ${UNSET} = {};\n`;
  assert.ok(
    storagePinFindings({ ...input, vrtConfig }).some((f) =>
      /must not redefine E2E_STORAGE_UNSET/.test(f),
    ),
  );
});

test("the pin's port is one the object store publishes, and the one .env.example recommends", () => {
  assert.deepEqual(portBindingFindings(real()), []);
});

test("a pin moved to the container's own port is red on both halves", () => {
  const input = real();
  const helper = input.helper.replace(
    /S3_ENDPOINT: "http:\/\/localhost:\d+"/,
    'S3_ENDPOINT: "http://localhost:8333"',
  );
  assert.notEqual(helper, input.helper, "fixture: the endpoint line must exist");
  const findings = portBindingFindings({ ...input, helper });
  assert.ok(
    findings.some((f) => /must publish host port 8333/.test(f)),
    findings.join("\n"),
  );
  assert.ok(
    findings.some((f) => /must recommend port 8333 for S3_ENDPOINT/.test(f)),
    findings.join("\n"),
  );
});

test("dropping the published host port is red even though the pin is untouched", () => {
  const input = real();
  const compose = input.compose.replace(/\n\s+- "9000:\d+".*(?=\n)/, "");
  assert.notEqual(compose, input.compose, "fixture: the S3 publish line must exist");
  const findings = portBindingFindings({ ...input, compose });
  assert.ok(
    findings.some((f) => /must publish host port 9000/.test(f)),
    findings.join("\n"),
  );
});

test("renaming the compose service without telling this contract is red", () => {
  const input = real();
  const compose = input.compose.replace(`\n  ${OBJECT_STORE}:\n`, "\n  blobs:\n");
  assert.notEqual(compose, input.compose, "fixture: the service key must exist");
  const findings = portBindingFindings({ ...input, compose });
  assert.ok(
    findings.some((f) => new RegExp(`must keep a .${OBJECT_STORE}. service`).test(f)),
    findings.join("\n"),
  );
});

test("publishing the pin's port onto some other container port is red", () => {
  const input = real();
  const compose = input.compose.replace('- "9000:8333"', '- "9000:8888"');
  assert.notEqual(compose, input.compose, "fixture: the S3 publish line must exist");
  const findings = portBindingFindings({ ...input, compose });
  assert.ok(
    findings.some((f) => /must publish host port 9000 onto container port 8333/.test(f)),
    findings.join("\n"),
  );
});

test("moving the pin onto the filer's published port is red — that port is not the S3 API", () => {
  const input = real();
  const helper = input.helper.replace(
    /S3_ENDPOINT: "http:\/\/localhost:\d+"/,
    'S3_ENDPOINT: "http://localhost:9091"',
  );
  const example = input.example.replace(
    /^# S3_ENDPOINT=http:\/\/localhost:\d+$/m,
    "# S3_ENDPOINT=http://localhost:9091",
  );
  assert.notEqual(helper, input.helper, "fixture: the endpoint line must exist");
  assert.notEqual(example, input.example, "fixture: the env example line must exist");
  const findings = portBindingFindings({ ...input, helper, example });
  assert.ok(
    findings.some((f) => /must publish host port 9091 onto container port 8333/.test(f)),
    findings.join("\n"),
  );
});

test("the long form of a ports entry reads the same as the short form", () => {
  const input = real();
  const compose = input.compose.replace(
    '- "9000:8333"',
    '- target: 8333\n        published: "9000"\n        protocol: tcp',
  );
  assert.notEqual(compose, input.compose, "fixture: the S3 publish line must exist");
  assert.deepEqual(portBindingFindings({ ...input, compose }), []);
});

test("losing every in-network address is red — it is where the S3 API's port is read", () => {
  const input = real();
  const compose = input.compose.replaceAll(`http://${OBJECT_STORE}:8333`, "http://elsewhere:8333");
  assert.notEqual(compose, input.compose, "fixture: the in-network address must exist");
  const findings = portBindingFindings({ ...input, compose });
  assert.ok(
    findings.some((f) => new RegExp(`must address the store as http://${OBJECT_STORE}`).test(f)),
    findings.join("\n"),
  );
});

test("two in-network addresses naming different ports is red, not a guess", () => {
  const input = real();
  const compose = input.compose.replace(
    `LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT: http://${OBJECT_STORE}:8333`,
    `LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT: http://${OBJECT_STORE}:8444`,
  );
  assert.notEqual(compose, input.compose, "fixture: the first endpoint must exist");
  const findings = portBindingFindings({ ...input, compose });
  assert.ok(
    findings.some((f) => /names more than one port/.test(f)),
    findings.join("\n"),
  );
});

test("an environment written as a list reads the same as a mapping", () => {
  // The in-network address is read from the document's TEXT precisely so the
  // `environment:` shape cannot decide the verdict: compose accepts a mapping
  // and a list, and the bucket initializer carries the same address inside a
  // shell one-liner. A synthetic document is the fixture here, because
  // rewriting the real file's mapping into a list is not a one-line edit.
  const input = real();
  const asList = [
    "services:",
    `  ${OBJECT_STORE}:`,
    "    ports:",
    '      - "9000:8333"',
    "  caller:",
    "    environment:",
    `      - LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT=http://${OBJECT_STORE}:8333`,
    "",
  ].join("\n");
  assert.deepEqual(portBindingFindings({ ...input, compose: asList }), []);

  // Same document, the address only inside a command string.
  const inCommand = [
    "services:",
    `  ${OBJECT_STORE}:`,
    "    ports:",
    '      - "9000:8333"',
    "  init:",
    `    command: ["sh", "-c", "aws --endpoint-url http://${OBJECT_STORE}:8333 s3api list-buckets"]`,
    "",
  ].join("\n");
  assert.deepEqual(portBindingFindings({ ...input, compose: inCommand }), []);
});

test("every tolerance the ports reader claims is exercised, and /udp is not one", () => {
  const input = real();
  const green = [
    '- "127.0.0.1:9000:8333"',
    '- "[::1]:9000:8333"',
    "- 9000:8333",
    '- "9000:8333/tcp"',
    '- target: 8333\n        published: "9000"',
    "- target: 8333\n        published: 9000",
  ];
  for (const form of green) {
    const compose = input.compose.replace('- "9000:8333"', form);
    assert.notEqual(compose, input.compose, `fixture: ${form}`);
    assert.deepEqual(portBindingFindings({ ...input, compose }), [], `must accept ${form}`);
  }
  for (const form of ['- "9000:8333/udp"', '- "9000-9001:8333-8334"']) {
    const compose = input.compose.replace('- "9000:8333"', form);
    assert.notEqual(compose, input.compose, `fixture: ${form}`);
    assert.ok(
      portBindingFindings({ ...input, compose }).some((f) => /must publish host port 9000/.test(f)),
      `must refuse ${form}`,
    );
  }
});

test("the env example's tolerances are exercised, and an uncommented default is not one", () => {
  const input = real();
  const line = /^# S3_ENDPOINT=http:\/\/localhost:\d+$/m;
  for (const form of [
    "#S3_ENDPOINT=http://localhost:9000",
    "# S3_ENDPOINT=http://127.0.0.1:9000",
    "# S3_ENDPOINT=http://localhost:9000/",
    "# S3_ENDPOINT=http://localhost:9000 ",
  ]) {
    const example = input.example.replace(line, form);
    assert.notEqual(example, input.example, `fixture: ${form}`);
    assert.deepEqual(portBindingFindings({ ...input, example }), [], `must accept ${form}`);
  }
  // Uncommenting it turns a recommendation into every operator's default.
  const example = input.example.replace(line, "S3_ENDPOINT=http://localhost:9000");
  assert.notEqual(example, input.example, "fixture: the env example line must exist");
  assert.ok(
    portBindingFindings({ ...input, example }).some((f) => /as a COMMENTED line/.test(f)),
    "an uncommented S3_ENDPOINT must be red",
  );
});

test("a pin with no port at all is red before anything else is read", () => {
  const input = real();
  const helper = input.helper.replace(
    /S3_ENDPOINT: "http:\/\/localhost:\d+"/,
    'S3_ENDPOINT: "http://localhost"',
  );
  assert.notEqual(helper, input.helper, "fixture: the endpoint line must exist");
  assert.deepEqual(portBindingFindings({ ...input, helper }), [
    `${CONFIGURED}.S3_ENDPOINT must name an explicit port — got "http://localhost"`,
  ]);
});
