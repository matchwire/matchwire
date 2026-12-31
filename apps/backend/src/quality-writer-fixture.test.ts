import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as url from "node:url";
import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { writerFixture } from "./testing/quality-writer-fixture";

vi.mock("node:url", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:url")>();
  return { ...actual, fileURLToPath: vi.fn(actual.fileURLToPath) };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdtempSync: vi.fn(actual.mkdtempSync) };
});

test("the actual writer specimen changes only the title and preserves the named projection", () => {
  const fixture = writerFixture();
  try {
    const git = (args: string[]) =>
      execFileSync("git", ["-C", fixture.repository, ...args], { encoding: "utf8" }).trim();
    expect(git(["diff", "--name-only", `${fixture.discovery}^`, fixture.discovery])).toBe(
      fixture.path,
    );
    const source = git(["show", `${fixture.discovery}^:${fixture.path}`]);
    const changed = git(["show", `${fixture.discovery}:${fixture.path}`]);
    expect(changed.replace(fixture.expression, "return postingRecordOutput(record, name);")).toBe(
      source,
    );
    expect(git(["rev-parse", `${fixture.main}^{tree}`])).toBe(
      git(["rev-parse", `${fixture.discovery}^{tree}`]),
    );
    const record = { posting: { title: "Saved title", occupations: [{ code: "test" }] } };
    const posting = {
      ...record.posting,
      occupations: [{ code: "test", name: "Named occupation" }],
    };
    const output = { jobId: "job", posting, version: 7, publishedAt: null, updatedAt: "timestamp" };
    const name = vi.fn();
    const project = vi.fn(() => output);
    const fill = vi.fn(() => posting);
    const actual = runInNewContext(`(() => { ${fixture.expression} })()`, {
      record,
      name,
      postingRecordOutput: project,
      fillOccupations: fill,
    });
    expect(actual).toEqual({
      ...output,
      posting: { ...posting, title: "Synthetic changed title" },
    });
    expect(project).toHaveBeenCalledWith(record, name);
    expect(fill).toHaveBeenCalledWith(record.posting, name);
  } finally {
    fs.rmSync(fixture.parent, { recursive: true, force: true });
  }
});

test("source drift fails before a specimen is returned and removes its owned directory", () => {
  const owner = fs.mkdtempSync(join(tmpdir(), "writer-drift-test-"));
  try {
    const repository = join(owner, "repository");
    const git = (args: string[]) =>
      execFileSync("git", ["-C", repository, ...args], { stdio: "ignore" });
    fs.mkdirSync(join(repository, "packages/mcp/src"), { recursive: true });
    git(["init", "--quiet"]);
    fs.writeFileSync(join(repository, "packages/mcp/src/job-posting-tools.ts"), "export {};\n");
    git(["add", "."]);
    git([
      "-c",
      "user.name=Quality",
      "-c",
      "user.email=quality@example.invalid",
      "commit",
      "-qm",
      "Specimen",
    ]);
    const fixtureParent = join(owner, "fixture");
    vi.spyOn(url, "fileURLToPath").mockReturnValueOnce(repository);
    vi.spyOn(fs, "mkdtempSync").mockImplementationOnce(() => {
      fs.mkdirSync(fixtureParent);
      return fixtureParent;
    });
    expect(() => writerFixture()).toThrow("fixture-source-drift");
    expect(fs.readdirSync(owner)).toEqual(["repository"]);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(owner, { recursive: true, force: true });
  }
});
