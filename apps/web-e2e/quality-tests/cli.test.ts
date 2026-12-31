import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { z } from "zod";

test("actual UI CLI refuses absent credentials, consumed attempts and unsupported commands before setup", () => {
  const root = mkdtempSync(join(tmpdir(), "ui-cli-negative-"));
  try {
    for (const [args, attempt, status, purpose] of [
      [["explore"], "1", "unconfigured"],
      [["explore"], "2", "consumed_or_unsupported_run"],
      [["resume"], "1", "environment_error", "chat"],
      [["explore"], "1", "unconfigured", "interview"],
      [["explore"], "1", "environment_error", "unknown"],
    ] as const) {
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          createRequire(import.meta.url).resolve("tsx"),
          fileURLToPath(new URL("../helpers/quality-ui-cli.ts", import.meta.url)),
          ...args,
        ],
        {
          encoding: "utf8",
          timeout: 15000,
          env: {
            PATH: process.env.PATH,
            TMPDIR: root,
            GITHUB_ACTIONS: "true",
            GITHUB_EVENT_NAME: "workflow_dispatch",
            GITHUB_RUN_ATTEMPT: attempt,
            MW_UI_PURPOSE: purpose,
            CLAUDE_CODE_OAUTH_TOKEN: "",
            ANTHROPIC_API_KEY: "synthetic-not-forwarded",
          },
        },
      );
      assert.equal(child.status, 1, child.stderr);
      const report = z
        .strictObject({ status: z.string(), phase: z.literal("explore"), store: z.string() })
        .parse(JSON.parse(child.stdout));
      assert.equal(report.status, status);
      assert.doesNotMatch(child.stdout + child.stderr, /synthetic-not-forwarded/);
      assert.equal(existsSync(join(dirname(report.store), "private")), false);
      assert.deepEqual(readdirSync(report.store), []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed replay is rejected before any database connection", async () => {
  const { createServer } = await import("node:net");
  const { execFile } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "ui-cli-reader-"));
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const source = join(root, "invalid.json");
    writeFileSync(source, "{}");
    const result = await new Promise<{ code: unknown; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(
          process.execPath,
          [
            "--import",
            createRequire(import.meta.url).resolve("tsx"),
            fileURLToPath(new URL("../helpers/quality-ui-cli.ts", import.meta.url)),
            "replay",
            source,
          ],
          {
            timeout: 15000,
            env: {
              PATH: process.env.PATH,
              TMPDIR: root,
              DATABASE_URL: `postgresql://matchwire:matchwire@127.0.0.1:${address.port}/matchwire`,
            },
          },
          (error, stdout, stderr) => resolve({ code: error?.code, stdout, stderr }),
        );
      },
    );
    assert.equal(result.code, 1, result.stderr);
    assert.equal(connections, 0);
    const report = z
      .strictObject({
        status: z.literal("environment_error"),
        phase: z.literal("replay"),
        store: z.string(),
      })
      .parse(JSON.parse(result.stdout));
    assert.equal(existsSync(join(dirname(report.store), "private")), false);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    rmSync(root, { recursive: true, force: true });
  }
});
