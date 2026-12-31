import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { devChildEnv } from "./dev.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_LAUNCHER_URL = pathToFileURL(join(REPO_ROOT, "scripts/dev.mjs")).href;

test("the pathless harness Anthropic base URL is absent from the child environment", () => {
  const sourceEnv = {
    ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    ANTHROPIC_API_KEY: "test-key",
    UNRELATED: "unchanged",
  };

  const childEnv = devChildEnv(sourceEnv);

  assert.equal(Object.hasOwn(childEnv, "ANTHROPIC_BASE_URL"), false);
  assert.equal(childEnv.ANTHROPIC_API_KEY, "test-key");
  assert.equal(childEnv.UNRELATED, "unchanged");
  assert.equal(sourceEnv.ANTHROPIC_BASE_URL, "https://api.anthropic.com");
});

for (const baseUrl of [
  "https://api.anthropic.com/v1",
  "https://api.anthropic.com/",
  "https://anthropic-proxy.example.test/v1",
]) {
  test(`an explicit Anthropic base URL is preserved byte-for-byte: ${baseUrl}`, () => {
    assert.equal(devChildEnv({ ANTHROPIC_BASE_URL: baseUrl }).ANTHROPIC_BASE_URL, baseUrl);
  });
}

test("an unset Anthropic base URL and unrelated environment entries are preserved", () => {
  const sourceEnv = { ANTHROPIC_API_KEY: "test-key", UNRELATED: "unchanged" };
  const childEnv = devChildEnv(sourceEnv);

  assert.equal(Object.hasOwn(childEnv, "ANTHROPIC_BASE_URL"), false);
  assert.deepEqual(childEnv, sourceEnv);
  assert.notEqual(childEnv, sourceEnv);
});

test("root pnpm dev and just dev keep the launcher, task, port, and auth wiring", () => {
  const rootPackageJson = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(rootPackageJson.scripts.dev, "node scripts/dev.mjs");

  const justfile = readFileSync(join(REPO_ROOT, "justfile"), "utf8");
  const devRecipe = /\ndev:\n((?: {4}.*\n|\n)+)/.exec(justfile)?.[1] ?? "";
  assert.match(devRecipe, /BETTER_AUTH_URL=.*dev-auth-base-url\.mjs/);
  assert.match(devRecipe, /MW_WEB_PORT=\{\{web_port\}\}/);
  assert.match(devRecipe, /MW_BACKEND_PORT=\{\{backend_port\}\}/);
  assert.match(devRecipe, /MW_DOCS_PORT=\{\{docs_port\}\}/);
  assert.match(devRecipe, /pnpm dev/);
  // A nested `just` resolves the ports again, so the recipe names each one on
  // the call that prints the addresses.
  const urlsCall = /^ {4}@just (.*) urls$/m.exec(devRecipe)?.[1].split(" ") ?? [];
  for (const name of ["web_port", "backend_port", "docs_port"]) {
    assert.ok(urlsCall.includes(`${name}={{${name}}}`), `dev hands ${name} to urls`);
  }
});

// The three names are an interface: a person who overrides a port for one run
// passes `just --set web_port …` (ADR-0071). Without an override the script
// reads the checkout's own path.
test("the justfile reads each port from dev-ports.mjs and urls prints the docs address", () => {
  const justfile = readFileSync(join(REPO_ROOT, "justfile"), "utf8");
  for (const role of ["web", "backend", "docs"]) {
    assert.ok(
      justfile.includes(`\n${role}_port := \`node scripts/dev-ports.mjs ${role}\`\n`),
      `${role}_port is evaluated from the script`,
    );
  }
  const urlsRecipe = /\nurls:\n((?: {4}.*\n)+)/.exec(justfile)?.[1] ?? "";
  assert.match(urlsRecipe, /@echo "docs +http:\/\/localhost:\{\{docs_port\}\}"\n/);
  assert.match(urlsRecipe, /@echo "web +http:\/\/localhost:\{\{web_port\}\}"\n/);
  assert.match(urlsRecipe, /@echo "backend +http:\/\/localhost:\{\{backend_port\}\}"\n/);
});

function runLifecycleFixture(childSource) {
  const runnerSource = `
    import { runDev } from ${JSON.stringify(DEV_LAUNCHER_URL)};
    await runDev({
      command: process.execPath,
      args: ["--input-type=module", "--eval", ${JSON.stringify(childSource)}],
    });
  `;
  return spawnSync(process.execPath, ["--input-type=module", "--eval", runnerSource], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

test("the launcher preserves a child non-zero exit code", () => {
  const result = runLifecycleFixture("process.exitCode = 23;");
  assert.equal(result.status, 23, result.stderr);
  assert.equal(result.signal, null);
});

test("the launcher preserves a child termination signal", {
  skip: process.platform === "win32",
}, () => {
  const result = runLifecycleFixture('process.kill(process.pid, "SIGTERM");');
  assert.equal(result.status, null, result.stderr);
  assert.equal(result.signal, "SIGTERM");
});
