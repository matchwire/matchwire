import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { revisionCommand } from "./testing/quality-revisions";

test("host fetch authorization is repository scoped, transient and absent from setup or other children", async () => {
  const root = mkdtempSync(join(tmpdir(), "revision-auth-"));
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  execFileSync(git, ["init", root], { stdio: "ignore" });
  const bin = join(root, "bin");
  mkdirSync(bin);
  const token = "synthetic-fetch-credential";
  const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  writeFileSync(
    join(bin, "git"),
    `#!${process.execPath}
const {spawnSync}=require('node:child_process');
const query=url=>spawnSync(${JSON.stringify(git)},['config','--get-urlmatch','http.extraheader',url],{encoding:'utf8'}).stdout.trim();
require("node:fs").writeFileSync(${JSON.stringify(join(root, "observation.json"))},JSON.stringify({
  scoped:query('https://github.com/test/repository')===${JSON.stringify(header)},
  gitSuffix:query('https://github.com/test/repository.git')===${JSON.stringify(header)},
  other:!!query('https://github.com/test/another'),
  rawToken:!!process.env.GH_TOKEN,
  argvSecret:process.argv.some(a=>a.includes(${JSON.stringify(token)})||a.includes(${JSON.stringify(header)}))
}));
`,
  );
  chmodSync(join(bin, "git"), 0o700);
  const before = readFileSync(join(root, ".git/config"), "utf8");
  const priorConfig = process.env.GIT_CONFIG_VALUE_0;
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("GH_TOKEN", token);
  try {
    const observeRevisionCommand = async (action: string, setup: boolean, repository?: string) => {
      await revisionCommand(
        root,
        ["git", "-c", "core.hooksPath=/dev/null", action, "origin", "main"],
        AbortSignal.timeout(10000),
        setup,
        repository,
      );
      return JSON.parse(readFileSync(join(root, "observation.json"), "utf8"));
    };
    expect(await observeRevisionCommand("fetch", false, "test/repository")).toEqual({
      scoped: true,
      gitSuffix: true,
      other: false,
      rawToken: false,
      argvSecret: false,
    });
    for (const value of [
      await observeRevisionCommand("fetch", true, "test/repository"),
      await observeRevisionCommand("rev-parse", false, "test/repository"),
      await observeRevisionCommand("fetch", false),
    ])
      expect(value).toEqual({
        scoped: false,
        gitSuffix: false,
        other: false,
        rawToken: false,
        argvSecret: false,
      });
    expect(readFileSync(join(root, ".git/config"), "utf8")).toBe(before);
    expect(process.env.GIT_CONFIG_VALUE_0).toBe(priorConfig);
    expect(
      execFileSync(git, ["config", "--local", "--list"], { cwd: root, encoding: "utf8" }),
    ).not.toContain("extraheader");
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
