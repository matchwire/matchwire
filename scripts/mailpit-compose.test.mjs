import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const compose = readFileSync(join(REPO_ROOT, "compose.yaml"), "utf8");
const example = readFileSync(join(REPO_ROOT, ".env.example"), "utf8");
const justfile = readFileSync(join(REPO_ROOT, "justfile"), "utf8");

function composeService(name) {
  const marker = `\n  ${name}:\n`;
  const start = compose.indexOf(marker);
  assert.notEqual(start, -1, `${name} service not found`);
  const bodyStart = start + marker.length;
  const rest = compose.slice(bodyStart);
  const next = rest.search(/\n {2}[a-z0-9][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

test("Mailpit host ports are defaulted, and the justfile reads the same variables", () => {
  const mailpit = composeService("mailpit");
  // compose.yaml and the justfile cannot read one another, so each host port's
  // variable and default are one spelling held in both: the justfile's value is
  // compared with the one compose publishes, never spelled a third time here.
  const names = [];
  for (const [recipeVariable, containerPort] of [
    ["mailpit_smtp_port", 1025],
    ["mailpit_ui_port", 8025],
  ]) {
    const published = new RegExp(`"(?:[\\d.]+:)?\\$\\{(\\w+):-(\\d+)\\}:${containerPort}"`).exec(
      mailpit,
    );
    assert.ok(published, `Mailpit's ${containerPort} must publish a defaulted host port`);
    const [, name, fallback] = published;
    names.push(name);
    assert.ok(
      justfile.includes(`${recipeVariable} := env_var_or_default("${name}", "${fallback}")`),
      `the justfile's ${recipeVariable} must read ${name} with the default ${fallback}`,
    );
  }
  assert.notEqual(names[0], names[1], "the two host ports are overridden independently");
});

test("the env example enables no mail setting", () => {
  const activeMailSettings = example
    .split(/\r?\n/)
    .filter((line) => /^\s*MW_(?:MAILPIT_(?:SMTP|UI)_PORT|SMTP_(?:URL|FROM))=/.test(line));
  assert.deepEqual(activeMailSettings, []);
});

test("the focused live smoke recipe turns the live suite on", () => {
  assert.match(justfile, /MW_MAILPIT_LIVE=1/);
});
