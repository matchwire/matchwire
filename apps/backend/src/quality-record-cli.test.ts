import { spawnSync } from "node:child_process";
import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

function spawnReplayCli(input: string, output: string) {
  const require = createRequire(import.meta.url);
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      require.resolve("tsx"),
      fileURLToPath(new URL("./testing/quality-record-cli.ts", import.meta.url)),
      "--replay",
      input,
      "--output",
      output,
    ],
    { env: { PATH: process.env.PATH }, encoding: "utf8", timeout: CLI_CHILD_TIMEOUT_MS },
  );
  return result;
}

it(
  "rejects invalid standalone input before database initialization and writes only the safe outcome",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "quality-v2-cli-"));
    try {
      const input = join(directory, "input.json"),
        output = join(directory, "result.json");
      await writeFile(
        input,
        JSON.stringify({
          schemaVersion: 1,
          headers: { authorization: "Bearer synthetic-invalid" },
        }),
      );
      const result = spawnReplayCli(input, output);
      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(await readFile(output, "utf8"))).toEqual({
        verdict: "incomplete",
        termination: "invalid_input",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

it.each(["same", "normalized", "symlink", "hardlink"])(
  "preserves the discovery input when output aliases it through %s",
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), "quality-v2-cli-alias-"));
    try {
      const input = join(directory, "input.json");
      const original = JSON.stringify({ schemaVersion: 2, synthetic: "discovery evidence" });
      await writeFile(input, original);
      let output = input;
      if (kind === "normalized") output = `${directory}/./input.json`;
      if (kind === "symlink" || kind === "hardlink") {
        output = join(directory, "alias.json");
        const aliasing = kind === "symlink" ? symlink(input, output) : link(input, output);
        await aliasing;
      }
      const result = spawnReplayCli(input, output);
      expect(result.status).toBe(1);
      expect(await readFile(input, "utf8")).toBe(original);
      expect(await readFile(output, "utf8")).toBe(original);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);
