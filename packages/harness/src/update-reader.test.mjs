// update-reader.mjs: what the run stage refuses before it starts anything.
// The boundary itself
// is measured once on the built environment and is not a standing test
// (ADR-0264 rule 10); what stands here is that a run without a model key, and
// a pull request that is not Renovate's, start no container.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { KEY_VARIABLE, runUpdateReader } from "./update-reader.mjs";

let root;
before(() => {
  root = mkdtempSync(join(tmpdir(), "mw-update-reader-test-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

const RENOVATE = {
  number: 7,
  title: "chore(deps): update a dependency",
  body: "",
  headRefName: "renovate/a-dependency",
  headRefOid: "0123456789abcdef0123456789abcdef01234567",
  author: { is_bot: true, login: "app/renovate" },
  isCrossRepository: false,
};

/** Runs the stage against a `gh` that answers with `pr`, recording every command. */
function attempt(args, { pr = RENOVATE, key = "not-a-key" } = {}) {
  const calls = [];
  const lines = [];
  const run = (command, commandArgs) => {
    calls.push([command, ...commandArgs].join(" "));
    if (command === "gh" && commandArgs[0] === "pr" && commandArgs[1] === "view") {
      return { status: 0, stdout: Buffer.from(JSON.stringify(pr)) };
    }
    return { status: 1, stdout: Buffer.alloc(0) };
  };
  const status = runUpdateReader(args, { key, run, log: (line) => lines.push(line) });
  return { status, calls, lines };
}

test("a run that is handed no model key starts nothing and ends 2", () => {
  for (const key of ["", " \n"]) {
    const { status, calls, lines } = attempt(["7", join(root, "out")], { key });
    assert.equal(status, 2);
    assert.deepEqual(calls, []);
    assert.match(lines[0], /holds no key/);
  }
});

test("a pull request that is not Renovate's starts no container and ends 2", () => {
  const refused = [
    [{ ...RENOVATE, headRefName: "feature/renovate/x" }, /does not start with renovate\//],
    [
      { ...RENOVATE, author: { is_bot: false, login: "app/renovate" } },
      /Renovate is not its author/,
    ],
    [{ ...RENOVATE, author: { is_bot: true, login: "app/another" } }, /Renovate is not its author/],
    [{ ...RENOVATE, headRefOid: "--upload-pack=x" }, /not a commit id/],
    [{ ...RENOVATE, isCrossRepository: true }, /another repository/],
  ];
  for (const [pr, reason] of refused) {
    const { status, calls, lines } = attempt(["7", join(root, "out")], { pr });
    assert.equal(status, 2);
    assert.deepEqual(calls, [
      "gh pr view 7 --json number,title,body,headRefName,headRefOid,author,isCrossRepository",
    ]);
    assert.match(lines[0], reason);
  }
});

test("a model key and a Renovate pull request go on past the refusals", () => {
  const { status, calls } = attempt(["7", join(root, "out")]);
  // The fake `gh repo view` fails, so the run ends there with 1; what this
  // holds is that the refusals above are not refusing everything.
  assert.equal(calls.at(-1), "gh repo view --json nameWithOwner");
  assert.equal(status, 1);
});

test("the entry point takes the key out of the environment its children are started with", () => {
  // A `gh` that writes down whether it was handed the key, and fails.
  const bin = join(root, "bin");
  const seen = join(root, "seen");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh\nif [ -n "\${${KEY_VARIABLE}+set}" ]; then echo present > "${seen}"; else echo absent > "${seen}"; fi\nexit 1\n`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./update-reader.mjs", import.meta.url)), "7", join(root, "out-entry")],
    {
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        [KEY_VARIABLE]: "not-a-key",
      },
    },
  );
  assert.equal(result.status, 1);
  assert.equal(readFileSync(seen, "utf8"), "absent\n");
});
