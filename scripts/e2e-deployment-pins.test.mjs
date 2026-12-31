// Acceptance tests for the Playwright deployment pin contract
// (docs/decisions/0094, 0125): the web app decides per deployment whether
// every response carries `X-Robots-Tag: noindex`, and with no explicit value
// it falls back to NODE_ENV. A lane of apps/web-e2e/playwright.config.ts that
// does not pin the deployment reads the production indexing policy on the
// built bundle and the non-production one on the dev server, so the specs'
// public contract would hold or fail by how the server was started. The
// countermeasure is one shared definition spread on EVERY webServer lane.
//
// Same method as scripts/e2e-storage-pins.test.mjs: the config imports its
// siblings without an extension, so this runner cannot load it, and the
// property is structural anyway. The source is read comment-free,
// split into lanes on `command:` (the one property Playwright requires of
// every entry, wherever it sits on the line) and each lane is judged on its
// own. A spread AFTER the pin could overwrite it, so the pin is the lane's
// last spread.
// The checker is a pure function over source strings, so the failure modes
// are standing tests over fixtures.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deploymentNoindex } from "../apps/web/app/deployment-indexing.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const E2E_DIR = join(REPO_ROOT, "apps/web-e2e");
const HELPER = join(E2E_DIR, "helpers/deployment.ts");
const E2E_CONFIG = join(E2E_DIR, "playwright.config.ts");
const RELATIVE = "apps/web-e2e/playwright.config.ts";

const PIN = "E2E_DEPLOYMENT_PRODUCTION";
/** The variables the indexing decision reads besides NODE_ENV, with the pinned literals. */
const PINNED = { MW_DEPLOYMENT_ENV: '"production"', RAILWAY_ENVIRONMENT_NAME: '""' };

const read = (path) => readFileSync(path, "utf8");
// Comment-free view of a source: block comments first (a spread quoted inside
// `/* … */` must not count as a pin), then line comments.
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[^\n"'`]*\/\/.*$/gm, "");

/** `[key, valueLiteral]` pairs of the exported `as const` pin in helpers/deployment.ts. */
export function pinEntries(helperSource) {
  const body = code(helperSource).match(
    new RegExp(`export const ${PIN} = \\{([\\s\\S]*?)\\} as const;`),
  )?.[1];
  assert.ok(body, `helpers/deployment.ts must export an \`${PIN}\` object literal`);
  return [...body.matchAll(/^\s*(\w+):\s*(.*?),\s*$/gm)].map(([, key, value]) => [key, value]);
}

/** The webServer section of the config, one chunk per lane. */
export function webServerLanes(source) {
  const section = source.slice(source.indexOf("webServer:"));
  assert.ok(section.startsWith("webServer:"), "the config must declare a webServer");
  const lanes = section.split(/\bcommand:/).slice(1);
  assert.ok(lanes.length > 0, "the webServer section must contain at least one `command:` entry");
  return lanes;
}

/** Findings over the whole contract: the pin's values plus every lane of the config. Empty = green. */
export function deploymentPinFindings({ helper, e2eConfig }) {
  const findings = [];

  const entries = pinEntries(helper);
  const pinned = new Map(entries);
  const pinnedKeysJson = JSON.stringify(entries.map(([key]) => key).sort());
  if (pinnedKeysJson !== JSON.stringify(Object.keys(PINNED).sort())) {
    findings.push(`${PIN} must pin exactly ${Object.keys(PINNED).join(" and ")}`);
  }
  for (const [key, value] of Object.entries(PINNED)) {
    if (pinned.has(key) && pinned.get(key) !== value) {
      findings.push(
        `${PIN}.${key} must be ${value} — any other value moves the lanes off the production indexing policy`,
      );
    }
  }

  const source = code(e2eConfig);
  const lanes = webServerLanes(source);
  lanes.forEach((lane, index) => {
    const where = `${RELATIVE}: webServer lane ${index + 1} of ${lanes.length}`;
    if (!new RegExp(`\\.\\.\\.${PIN},`).test(lane)) {
      findings.push(
        `${where} must spread ...${PIN} — a lane without the pin reads its indexing policy from how the server was started`,
      );
    }
    const after = lane.split(`...${PIN},`).slice(1).join("");
    if (/\.\.\./.test(after)) {
      findings.push(
        `${where} spreads something after ...${PIN} — a later spread can overwrite the pin, so the pin goes last`,
      );
    }
    for (const key of Object.keys(PINNED)) {
      if (new RegExp(`\\b${key}\\b`).test(lane)) {
        findings.push(`${where} sets ${key} itself — the value belongs to ${PIN} alone`);
      }
    }
  });
  if (!new RegExp(`import \\{ ${PIN} \\} from "\\./helpers/deployment(\\.ts)?";`).test(source)) {
    findings.push(
      `${RELATIVE} must import ${PIN} from helpers/deployment — a local copy is how lanes drift apart`,
    );
  }
  if (new RegExp(`const ${PIN}\\b`).test(source)) {
    findings.push(`${RELATIVE} must not redefine ${PIN} locally`);
  }
  return findings;
}

const real = () => ({ helper: read(HELPER), e2eConfig: read(E2E_CONFIG) });
/** How many lanes a config source holds, so that no test spells the number. */
const laneCount = (e2eConfig) => webServerLanes(code(e2eConfig)).length;

/** Replace the Nth occurrence (1-based) of `from` with `to`, asserting it exists. */
function replaceNth(source, from, to, nth = 1) {
  let index = -1;
  for (let i = 0; i < nth; i += 1) {
    index = source.indexOf(from, index + 1);
    assert.notEqual(index, -1, `fixture: occurrence ${nth} of ${JSON.stringify(from)} must exist`);
  }
  return source.slice(0, index) + to + source.slice(index + from.length);
}

/** The pin as the environment a lane hands its server, literals unquoted. */
const pinnedEnv = (helper) =>
  Object.fromEntries(pinEntries(helper).map(([key, value]) => [key, JSON.parse(value)]));

test("every webServer lane spreads the deployment pin from the shared definition", () => {
  assert.deepEqual(deploymentPinFindings(real()), []);
});

test("the lane parser finds the config's servers, so the per-lane check judges more than one", () => {
  // A floor, not the count: a lane may be added, and a parser that stops
  // splitting would hand the per-lane loop a single lane that always passes.
  assert.ok(webServerLanes(code(real().e2eConfig)).length >= 2);
});

test("the pinned values read as an indexable deployment on the dev server and on the bundle", () => {
  const env = pinnedEnv(real().helper);
  assert.deepEqual(env, { MW_DEPLOYMENT_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "" });
  for (const NODE_ENV of ["development", "production"]) {
    assert.equal(deploymentNoindex({ ...env, NODE_ENV }), false, `NODE_ENV=${NODE_ENV}`);
  }
  // The premise the pin exists for: without it, the dev server is noindex.
  assert.equal(deploymentNoindex({ NODE_ENV: "development" }), true);
});

test("each lane is red on its own when its spread is missing", () => {
  const input = real();
  const total = laneCount(input.e2eConfig);
  for (let lane = 1; lane <= total; lane += 1) {
    const e2eConfig = replaceNth(input.e2eConfig, `...${PIN},`, "", lane);
    const findings = deploymentPinFindings({ ...input, e2eConfig });
    assert.deepEqual(
      findings.map((f) => f.slice(0, f.indexOf(" must spread"))),
      [`${RELATIVE}: webServer lane ${lane} of ${total}`],
      findings.join("\n"),
    );
  }
});

test("a lane whose only spread sits inside a block comment is red — prose never pins", () => {
  const input = real();
  const e2eConfig = replaceNth(input.e2eConfig, `...${PIN},`, `/* ...${PIN}, */`, 3);
  const findings = deploymentPinFindings({ ...input, e2eConfig });
  assert.ok(
    findings.some((f) =>
      f.includes(`webServer lane 3 of ${laneCount(input.e2eConfig)} must spread`),
    ),
    findings.join("\n"),
  );
});

test("a lane whose only spread sits behind a line comment is red", () => {
  const input = real();
  const e2eConfig = replaceNth(input.e2eConfig, `...${PIN},`, `// ...${PIN},`, 5);
  const findings = deploymentPinFindings({ ...input, e2eConfig });
  assert.ok(
    findings.some((f) =>
      f.includes(`webServer lane 5 of ${laneCount(input.e2eConfig)} must spread`),
    ),
    findings.join("\n"),
  );
});

test("a config that redefines the pin locally is red", () => {
  const input = real();
  const e2eConfig = `${input.e2eConfig}\nconst ${PIN} = {};\n`;
  assert.ok(
    deploymentPinFindings({ ...input, e2eConfig }).some((f) =>
      /must not redefine E2E_DEPLOYMENT_PRODUCTION/.test(f),
    ),
  );
});

test("a lane that sets a pinned variable itself is red — a later key would outrank the spread", () => {
  const input = real();
  const total = laneCount(input.e2eConfig);
  for (const key of Object.keys(PINNED)) {
    const e2eConfig = replaceNth(
      input.e2eConfig,
      `...${PIN},`,
      `...${PIN},\n        ${key}: "preview",`,
      2,
    );
    const findings = deploymentPinFindings({ ...input, e2eConfig });
    assert.ok(
      findings.some((f) => f.includes(`webServer lane 2 of ${total} sets ${key} itself`)),
      findings.join("\n"),
    );
  }
});

test("a lane that spreads anything after the pin is red — a later spread could overwrite it", () => {
  const input = real();
  const e2eConfig = replaceNth(
    input.e2eConfig,
    `...${PIN},`,
    `...${PIN},\n        ...process.env,`,
    4,
  );
  const findings = deploymentPinFindings({ ...input, e2eConfig });
  assert.deepEqual(
    findings.map((f) => f.slice(0, f.indexOf(" — "))),
    [
      `${RELATIVE}: webServer lane 4 of ${laneCount(input.e2eConfig)} spreads something after ...${PIN}`,
    ],
    findings.join("\n"),
  );
});

test("a lane appended on one line without the pin is red", () => {
  const input = real();
  const appended = laneCount(input.e2eConfig) + 1;
  const at = input.e2eConfig.lastIndexOf("\n  ],");
  assert.notEqual(at, -1, "fixture: the webServer array must close");
  const e2eConfig = `${input.e2eConfig.slice(0, at)}\n    { command: "pnpm start", url: "http://localhost:1" },${input.e2eConfig.slice(at)}`;
  const findings = deploymentPinFindings({ ...input, e2eConfig });
  assert.ok(
    findings.some((f) => f.includes(`webServer lane ${appended} of ${appended} must spread`)),
    findings.join("\n"),
  );
});

test("a pin off the production deployment is red", () => {
  const input = real();
  const preview = input.helper.replace(
    'MW_DEPLOYMENT_ENV: "production"',
    'MW_DEPLOYMENT_ENV: "preview"',
  );
  assert.notEqual(preview, input.helper, "fixture: the deployment line must exist");
  assert.ok(
    deploymentPinFindings({ ...input, helper: preview }).some((f) =>
      /E2E_DEPLOYMENT_PRODUCTION\.MW_DEPLOYMENT_ENV must be "production"/.test(f),
    ),
  );
  assert.equal(deploymentNoindex({ ...pinnedEnv(preview), NODE_ENV: "production" }), true);

  const railway = input.helper.replace(
    'RAILWAY_ENVIRONMENT_NAME: ""',
    'RAILWAY_ENVIRONMENT_NAME: "dev"',
  );
  assert.notEqual(railway, input.helper, "fixture: the Railway line must exist");
  assert.ok(
    deploymentPinFindings({ ...input, helper: railway }).some((f) =>
      /E2E_DEPLOYMENT_PRODUCTION\.RAILWAY_ENVIRONMENT_NAME must be ""/.test(f),
    ),
  );
  assert.equal(deploymentNoindex({ ...pinnedEnv(railway), NODE_ENV: "production" }), true);
});

test("a pin that drops a variable is red — the machine's value would decide", () => {
  const input = real();
  const dropped = input.helper.replace(/^\s*RAILWAY_ENVIRONMENT_NAME: "",\n/m, "");
  assert.notEqual(dropped, input.helper, "fixture: the Railway line must exist");
  assert.ok(
    deploymentPinFindings({ ...input, helper: dropped }).some((f) => /must pin exactly/.test(f)),
  );
});
