// The tool of the CLA gate (ADR-0090), against a GitHub that this file makes
// up. Every identity here is invented: logins that end in
// `-example`, ids from 1001 and addresses under example.com.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  COMMENTER,
  committerOf,
  committers,
  head,
  judgeCommitter,
  main,
  prompts,
  RERUN_MARKER,
  rerun,
  rerunNotice,
  SENTENCE,
  sign,
} from "./cla-gate.mjs";

const REPO = "example/repo";
const CFG = {
  repo: REPO,
  maintainer: "keeper-example",
  path: "sig/cla.json",
  branch: "sigs",
  notice: true,
};
const RECORD_PATH = `repos/${REPO}/contents/sig/cla.json`;
const AUTHOR = { name: "Ada", user: { login: "ada-example", databaseId: 1001 } };
const BEA = { name: "Bea", user: { login: "bea-example", databaseId: 1002 } };
const KEEPER = { name: "Keeper", user: { login: "keeper-example", databaseId: 1003 } };
const entryOf = (who) => ({ name: who.user.login, id: who.user.databaseId });
/** A commit with its Git author and, when given, a committer. */
const authored = (oid, author, committer) => ({
  commit: { oid: oid.repeat(40), author, committer },
});
/**
 * A commit of `author` whose message names Bea and a tool on `Co-authored-by`
 * lines. It carries what GitHub would answer if the tool asked for the message
 * and for the list of authors, which claims more authors than it holds.
 */
const coauthored = (oid, author) => ({
  commit: {
    ...authored(oid, author).commit,
    message:
      "work\n\nCo-authored-by: Bea <1002+bea-example@users.noreply.github.com>\nCo-authored-by: A tool <tool@example.invalid>",
    authors: {
      totalCount: 101,
      nodes: [author, BEA, { name: "A tool", email: "tool@example.invalid", user: null }],
    },
  },
});
/** A Git author whose address GitHub linked to no account. */
const UNLINKED = { name: "Una", user: null };
/** The action's comment while someone has to sign, and once everyone has. */
const ASKING = `<br/>Thank you for your submission.<br/>\n   - - -\n   ${SENTENCE}\n   - - -\n   <sub>Posted by the **CLA Assistant Lite bot**.</sub>`;
const ALL_SIGNED =
  "All contributors have signed the CLA<br/><sub>Posted by the ****CLA Assistant Lite bot****.</sub>";
/** A comment of the job's account, changed at second `at` of a made-up minute. */
const posted = (id, body, at, login = COMMENTER) => ({
  id,
  user: { login },
  body,
  updated_at: `2001-02-03T04:05:${String(at).padStart(2, "0")}Z`,
});

/** The head of pull request 7: a commit and a branch in a fork. */
const HEAD = { sha: "a".repeat(40), ref: "patch-1", repo: { id: 61 } };
const PULL = { state: "open", head: HEAD };
/** A `pull_request_target` run of the CLA workflow. By default it is a failed run of pull request 7's head. */
const aRun = (id, conclusion = "failure", over = {}) => ({
  id,
  event: "pull_request_target",
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  head_sha: HEAD.sha,
  head_branch: HEAD.ref,
  head_repository: { id: HEAD.repo.id },
  // GitHub fills this list by the branch name, so it can name another pull request.
  pull_requests: [{ number: 8 }],
  ...over,
});
/** The newer run of another fork's pull request, whose branch has the same name. */
const otherRun = (conclusion) =>
  aRun(902, conclusion, { head_sha: "b".repeat(40), head_repository: { id: 62 } });
/** The id of the run for the comment, from which `rerun` reads the workflow, 5. */
const SELF = 77;

/**
 * The API as the tool reads and writes it. `conflicts` writes of the record
 * answer 409 first. `runs` are the runs of workflow 5, newest first. A start
 * of a run in `refuse` throws that message, and `onWait` is called with the
 * state each time the tool waits.
 */
function github({
  commits = [],
  signed = [],
  record = "there",
  comments = [],
  conflicts = 0,
  pull = PULL,
  runs = [],
  refuse = {},
  onWait = () => {},
} = {}) {
  const state = {
    content: { signedContributors: signed },
    sha: "blob-1",
    comments: [...comments],
    writes: [],
    removed: [],
    reads: 0,
    runs: runs.map((r) => ({ ...r })),
    started: [],
    waits: [],
    lists: [],
  };
  let left = conflicts;
  const t = {
    graphql: (query, vars) => {
      // The tool asks for neither the message of a commit nor its list of authors.
      assert.doesNotMatch(query, /\b(message|authors)\b/);
      assert.deepEqual(vars, { owner: "example", name: "repo", number: 7 });
      return {
        data: {
          repository: { pullRequest: { commits: { totalCount: commits.length, nodes: commits } } },
        },
      };
    },
    api: (path) => {
      if (path === `${RECORD_PATH}?ref=sigs`) {
        state.reads += 1;
        if (record === "missing") return null;
        const text = record === "there" ? JSON.stringify(state.content) : record;
        return { sha: state.sha, content: Buffer.from(text).toString("base64") };
      }
      const page = /^repos\/example\/repo\/issues\/7\/comments\?per_page=100&page=(\d+)$/.exec(
        path,
      )?.[1];
      if (page !== undefined) return state.comments.slice((page - 1) * 100, page * 100);
      if (path === `repos/${REPO}/pulls/7`) return pull;
      if (path === `repos/${REPO}/actions/runs/${SELF}`) return { id: SELF, workflow_id: 5 };
      const one = /^repos\/example\/repo\/actions\/runs\/(\d+)$/.exec(path)?.[1];
      if (one !== undefined) return state.runs.find((r) => r.id === Number(one)) ?? null;
      const [list, query] = path.split("?");
      if (list === `repos/${REPO}/actions/workflows/5/runs`) {
        // GitHub filters by whatever the request names, and by nothing else.
        const asked = new URLSearchParams(query);
        state.lists.push(Object.fromEntries(asked));
        const all = state.runs.filter(
          (r) =>
            (!asked.has("branch") || r.head_branch === asked.get("branch")) &&
            (!asked.has("head_sha") || r.head_sha === asked.get("head_sha")) &&
            (!asked.has("event") || r.event === asked.get("event")),
        );
        const size = Number(asked.get("per_page") ?? 30);
        const from = (Number(asked.get("page") ?? 1) - 1) * size;
        // A copy, so that the tool sees a later change only when it lists again.
        return structuredClone({
          total_count: all.length,
          workflow_runs: all.slice(from, from + size),
        });
      }
      throw new Error(`unexpected read ${path}`);
    },
    write: (method, path, body) => {
      state.writes.push({ method, path, body });
      if (method === "PUT" && left > 0) {
        left -= 1;
        // Another writer got there first: the record moved to a new blob.
        state.sha = `blob-moved-${left}`;
        throw Object.assign(new Error("conflict"), { status: 409 });
      }
      if (method === "POST") {
        const id = 500 + state.writes.filter((w) => w.method === "POST").length - 1;
        state.comments.push({ id, user: { login: COMMENTER }, body: body.body });
      }
      if (method === "PATCH")
        state.comments.find((c) => path.endsWith(`/${c.id}`)).body = body.body;
      return {};
    },
    remove: (path) => {
      const id = Number(/^repos\/example\/repo\/issues\/comments\/(\d+)$/.exec(path)?.[1]);
      const at = state.comments.findIndex((c) => c.id === id);
      if (at < 0) throw Object.assign(new Error("Not Found"), { status: 404 });
      state.comments.splice(at, 1);
      state.removed.push(id);
    },
    start: (path) => {
      const id = Number(/^repos\/example\/repo\/actions\/runs\/(\d+)\/rerun$/.exec(path)?.[1]);
      state.started.push(id);
      if (refuse[id] !== undefined) throw Object.assign(new Error(refuse[id]), { status: 403 });
      // A run that was started again shows no conclusion until it ends.
      Object.assign(
        state.runs.find((r) => r.id === id),
        { status: "queued", conclusion: null },
      );
    },
    wait: (ms) => {
      state.waits.push(ms);
      onWait(state);
    },
  };
  return { t, state };
}

/** A signing comment by `who` on pull request 7. */
const signing = (who, extra = {}) => ({
  issue: { number: 7, pull_request: {} },
  comment: {
    id: 900,
    body: SENTENCE,
    created_at: "2001-02-03T04:05:06Z",
    user: { login: who.user.login, id: who.user.databaseId },
  },
  repository: { id: 42 },
  ...extra,
});

/** `main` with a private event file; returns the exit code and what it said. */
function run(mode, event, t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cla-gate-test-"));
  try {
    const path = join(dir, "event.json");
    writeFileSync(path, JSON.stringify(event));
    const said = [];
    const say = { log: (text) => said.push(text), error: (text) => said.push(text) };
    const base = {
      GITHUB_EVENT_PATH: path,
      GITHUB_REPOSITORY: REPO,
      MAINTAINER: CFG.maintainer,
      CLA_SIGNATURES_PATH: CFG.path,
      CLA_SIGNATURES_BRANCH: CFG.branch,
    };
    return { code: main([mode], { ...base, ...env }, t, say), said };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a commit's committer is the author's account, else the committer's, else a name with no account", () => {
  const committer = { name: "Cy", user: { login: "cy-example", databaseId: 1007 } };
  assert.deepEqual(committerOf(authored("a", AUTHOR, committer).commit), {
    name: "ada-example",
    id: 1001,
  });
  assert.deepEqual(committerOf(authored("a", UNLINKED, committer).commit), {
    name: "cy-example",
    id: 1007,
  });
  const nobody = { name: "Una", id: null };
  assert.deepEqual(committerOf(authored("a", UNLINKED, { name: "Cy", user: null }).commit), nobody);
  assert.deepEqual(committerOf(authored("a", UNLINKED).commit), nobody);

  const signed = new Set([1002]);
  const verdict = (name, id) => judgeCommitter({ name, id }, CFG.maintainer, signed);
  assert.equal(verdict("ada-example", 1001), "unsigned");
  assert.equal(verdict("bea-example", 1002), "pass");
  assert.equal(verdict("Una", null), "unknown");
  assert.equal(verdict("keeper-example", 1003), "pass");
  // The action's allowlist reads the name when there is no account, and `[bot]` anywhere.
  assert.equal(verdict("keeper-example", null), "pass");
  assert.equal(verdict("some-app[bot]", 1006), "pass");
  assert.equal(verdict("some[bot]-fan", 1008), "pass");
  assert.equal(verdict("Una [bot]", null), "pass");
  // The action drops github-actions by its account id before the allowlist.
  assert.equal(verdict("renamed-example", 41898282), "pass");

  const commits = [
    authored("a", AUTHOR),
    authored("b", AUTHOR),
    authored("c", BEA),
    authored("d", KEEPER),
    authored("e", UNLINKED),
    authored("f", UNLINKED),
    authored("g", { name: "Vic", user: null }),
    // The action takes one identity for each name, the first: this one is dropped.
    authored("h", { name: "ada-example", user: null }),
  ].map((node) => node.commit);
  const record = { signedContributors: [entryOf(BEA)] };
  assert.deepEqual(committers(commits, CFG.maintainer, record), { unsigned: [1001], unknown: 2 });
  // In the other order the name with no account stands, and the account is not asked.
  assert.deepEqual(committers([commits[7], commits[0]], CFG.maintainer, record), {
    unsigned: [],
    unknown: 1,
  });
});
test("sign records an unsigned committer once, in the action's shape, from the event and without a list of comments", () => {
  const { t, state } = github({ commits: [authored("a", AUTHOR)], signed: [entryOf(KEEPER)] });
  const api = (path) => {
    if (path.includes("/comments")) throw new Error(`sign read a list of comments: ${path}`);
    return t.api(path);
  };
  assert.equal(
    sign({ ...t, api }, CFG, signing(AUTHOR)),
    "recorded the signature of ada-example as a committer of #7",
  );
  assert.equal(state.writes.length, 1);
  const { method, path, body } = state.writes[0];
  assert.deepEqual([method, path], ["PUT", RECORD_PATH]);
  assert.deepEqual(Object.keys(body), ["message", "content", "branch", "sha"]);
  assert.deepEqual(
    [body.message, body.branch, body.sha],
    ["@ada-example has signed the CLA in example/repo#7", "sigs", "blob-1"],
  );
  const text = Buffer.from(body.content, "base64").toString("utf8");
  const written = JSON.parse(text);
  assert.equal(text, JSON.stringify(written, null, 2));
  assert.deepEqual(written.signedContributors, [
    entryOf(KEEPER),
    {
      name: "ada-example",
      id: 1001,
      comment_id: 900,
      created_at: "2001-02-03T04:05:06Z",
      repoId: 42,
      pullRequestNo: 7,
    },
  ]);
  assert.deepEqual(Object.keys(written.signedContributors[1]), [
    "name",
    "id",
    "comment_id",
    "created_at",
    "repoId",
    "pullRequestNo",
  ]);
  // The record now holds Ada, so the same comment again writes nothing.
  state.content = written;
  assert.match(sign(t, CFG, signing(AUTHOR)), /nothing recorded$/);
  assert.equal(state.writes.length, 1);

  // A record that does not exist yet is created, with no blob id to name.
  const fresh = github({ commits: [authored("a", AUTHOR)], record: "missing" });
  sign(fresh.t, CFG, signing(AUTHOR));
  assert.equal("sha" in fresh.state.writes[0].body, false);
});

test("sign writes nothing for anyone who is not an unsigned committer of the pull request", () => {
  const cy = { name: "Cy", user: { login: "cy-example", databaseId: 1007 } };
  const commits = [
    authored("a", AUTHOR, cy),
    authored("b", KEEPER),
    authored("c", UNLINKED),
    coauthored("d", AUTHOR),
  ];
  const quiet = (who, signed = []) => {
    const { t, state } = github({ commits, signed });
    assert.equal(
      sign(t, CFG, signing(who)),
      `${who.user.login} is not an unsigned committer of #7; nothing recorded`,
    );
    assert.deepEqual(state.writes, []);
  };
  quiet(AUTHOR, [entryOf(AUTHOR)]);
  quiet(KEEPER);
  // The author of commit `a` has an account, so its committer is not asked to sign.
  quiet(cy);
  // Bea is named on a `Co-authored-by` line of commit `d` and wrote no commit.
  quiet(BEA);
  quiet({ user: { login: "eve-example", databaseId: 1005 } });
  // Cy is the identity of a commit whose author GitHub linked to no account.
  const { t, state } = github({ commits: [authored("a", UNLINKED, cy)] });
  assert.match(sign(t, CFG, signing(cy)), /as a committer of #7$/);
  assert.equal(state.writes.length, 1);

  // Neither a comment on an issue nor another comment records anyone.
  const other = (event) => {
    const world = github({ commits });
    assert.deepEqual(run("sign", event, world.t), {
      code: 0,
      said: ["not a signing comment on a pull request; nothing recorded"],
    });
    assert.deepEqual(world.state.writes, []);
  };
  other(signing(AUTHOR, { issue: { number: 7 } }));
  other({ ...signing(AUTHOR), comment: { ...signing(AUTHOR).comment, body: "recheck" } });
  const viaMain = github({ commits });
  assert.equal(run("sign", signing(AUTHOR), viaMain.t).code, 0);
  assert.equal(viaMain.state.writes.length, 1);
});

test("sign reads the record again after a conflict and gives up after three", () => {
  const commits = [authored("a", AUTHOR)];
  const once = github({ commits, conflicts: 1 });
  sign(once.t, CFG, signing(AUTHOR));
  assert.equal(once.state.reads, 2);
  assert.deepEqual(
    once.state.writes.map((w) => w.body.sha),
    ["blob-1", "blob-moved-0"],
  );
  const last = JSON.parse(
    Buffer.from(once.state.writes[1].body.content, "base64").toString("utf8"),
  );
  assert.deepEqual(
    last.signedContributors.map((e) => e.id),
    [1001],
  );

  const thrice = github({ commits, conflicts: 3 });
  const { code, said } = run("sign", signing(AUTHOR), thrice.t);
  assert.equal(code, 1);
  assert.equal(thrice.state.writes.length, 3);
  assert.match(
    said.at(-1),
    /^::error::CLA sign could not finish — conflict\. Post the comment again\.$/,
  );
  // A record that someone else created in between answers 422, and is read again too.
  const created = github({ commits });
  let first = true;
  const racing = (method, path, body) => {
    if (!first) return created.t.write(method, path, body);
    first = false;
    throw Object.assign(new Error("sha was not supplied"), { status: 422 });
  };
  sign({ ...created.t, write: racing }, CFG, signing(AUTHOR));
  assert.equal(created.state.reads, 2);
  // A write that fails for another reason is not tried again.
  const denied = github({ commits });
  const write = () => {
    throw Object.assign(new Error("denied"), { status: 403 });
  };
  assert.throws(() => sign({ ...denied.t, write }, CFG, signing(AUTHOR)), /denied/);
  assert.equal(denied.state.reads, 1);
});

test("prompts keeps the prompt that was changed last and deletes the others", () => {
  const { t, state } = github({
    commits: [authored("a", AUTHOR)],
    comments: [posted(301, ASKING, 30), posted(302, ASKING, 10), posted(303, ALL_SIGNED, 20)],
  });
  assert.deepEqual(prompts(t, CFG, 7), { found: 3, deleted: [302, 303] });
  assert.deepEqual(
    state.comments.map((c) => c.id),
    [301],
  );
  // Ada has not signed, so the one prompt that is left stays, however often the step runs.
  assert.deepEqual(prompts(t, CFG, 7), { found: 1, deleted: [] });
  assert.deepEqual(state.writes, []);
});

test("prompts deletes a prompt that still asks once no committer is left to sign", () => {
  const stale = (commits, signed) => {
    const { t, state } = github({ commits, signed, comments: [posted(301, ASKING, 1)] });
    return [prompts(t, CFG, 7).deleted, state.removed];
  };
  assert.deepEqual(stale([authored("a", AUTHOR)], [entryOf(AUTHOR)]), [[301], [301]]);
  assert.deepEqual(stale([authored("a", KEEPER)], []), [[301], [301]]);
  // Someone has not signed, or has no account to sign with: the prompt stays.
  assert.deepEqual(stale([authored("a", AUTHOR)], []), [[], []]);
  assert.deepEqual(stale([authored("a", KEEPER), authored("b", UNLINKED)], []), [[], []]);
  // A person named on a `Co-authored-by` line is not asked, so the prompt goes.
  assert.deepEqual(stale([coauthored("a", AUTHOR)], [entryOf(AUTHOR)]), [[301], [301]]);
  // A prompt that says that all have signed asks nobody, and stays without a read of the commits.
  const { t, state } = github({
    commits: [authored("a", KEEPER)],
    comments: [posted(301, ALL_SIGNED, 1)],
  });
  let queries = 0;
  const graphql = (...args) => {
    queries += 1;
    return t.graphql(...args);
  };
  const warn = (text) => assert.fail(text);
  assert.deepEqual(prompts({ ...t, graphql }, CFG, 7, warn), { found: 1, deleted: [] });
  assert.deepEqual([queries, state.reads, state.removed], [0, 0, []]);
});

test("prompts deletes only the action's own comments, and finds them on a later page", () => {
  const others = Array.from({ length: 100 }, (_, i) =>
    posted(i + 1, `comment ${i}`, 0, "ada-example"),
  );
  const kept = [
    // A person who quotes the action's comment, the closing line included.
    posted(201, ASKING, 1, "ada-example"),
    // The notice of `rerun` on a comment event, even if it ended like the action's comments.
    posted(202, `${RERUN_MARKER}\n${ASKING}`, 2),
    // Another comment of the job's account that names the action without ending as it does.
    posted(203, "The review read the prompt of the CLA Assistant Lite bot.", 3),
    posted(204, `${ASKING}\nand a line after it`, 4),
  ];
  const { t, state } = github({
    commits: [authored("a", AUTHOR)],
    signed: [entryOf(AUTHOR)],
    comments: [...others, ...kept, posted(301, ASKING, 5), posted(302, `${ASKING}\n`, 6)],
  });
  assert.deepEqual(prompts(t, CFG, 7), { found: 2, deleted: [301, 302] });
  assert.deepEqual(state.comments.slice(100), kept);
});

test("prompts warns and exits 0 whatever it cannot read or delete", () => {
  const comments = [posted(301, ASKING, 1), posted(302, ASKING, 2)];
  const world = () => github({ commits: [authored("a", AUTHOR)], comments });
  const warned = [];
  const warn = (text) => warned.push(text);
  // A delete that fails: the other prompt is still judged, and nothing else is touched.
  const denied = world();
  const remove = () => {
    throw Object.assign(new Error("denied"), { status: 403 });
  };
  assert.deepEqual(prompts({ ...denied.t, remove }, CFG, 7, warn), { found: 2, deleted: [] });
  assert.deepEqual(warned.splice(0), [
    "::warning::a prompt of the CLA action was not deleted: denied",
  ]);
  // A list of comments that cannot be read: nothing is deleted.
  const api = () => {
    throw new Error("gh: HTTP 502");
  };
  assert.deepEqual(prompts({ ...world().t, api }, CFG, 7, warn), { found: 0, deleted: [] });
  // Commits that cannot be read: the older prompt is not deleted either.
  const unread = world();
  const graphql = () => {
    throw new Error("gh: HTTP 502");
  };
  assert.deepEqual(prompts({ ...unread.t, graphql }, CFG, 7, warn), { found: 2, deleted: [] });
  assert.deepEqual(unread.state.removed, []);
  assert.deepEqual(warned, [
    "::warning::the prompts of the CLA action were not read: gh: HTTP 502",
    "::warning::the prompts of the CLA action were not read: gh: HTTP 502",
  ]);

  // The command reads the pull request from either event and always exits 0.
  const onPush = world();
  assert.deepEqual(run("prompts", { pull_request: { number: 7 } }, onPush.t), {
    code: 0,
    said: ["Prompts of the CLA action on #7: 2 found, 1 deleted."],
  });
  assert.deepEqual(onPush.state.removed, [301]);
  const onComment = run("prompts", signing(AUTHOR), world().t);
  assert.deepEqual(onComment, {
    code: 0,
    said: ["Prompts of the CLA action on #7: 2 found, 1 deleted."],
  });
  const onIssue = run("prompts", signing(AUTHOR, { issue: { number: 7 } }), world().t);
  assert.deepEqual(onIssue, {
    code: 0,
    said: [
      "::warning::the prompts of the CLA action were not read: the event names no pull request",
    ],
  });
  assert.equal(run("prompts", signing(AUTHOR), { ...world().t, api }).code, 0);
  assert.equal(run("prompts", signing(AUTHOR), world().t, { MAINTAINER: "" }).code, 2);
});

/** A `recheck` comment on pull request 7. */
const RECHECK = { ...signing(AUTHOR), comment: { ...signing(AUTHOR).comment, body: "recheck" } };
/** A world in which nobody is left to sign on pull request 7: Ada wrote it and has signed. */
const settled = (options = {}) =>
  github({ commits: [authored("a", AUTHOR)], signed: [entryOf(AUTHOR)], ...options });
const NOTICE = { id: 600, user: { login: COMMENTER }, body: `${RERUN_MARKER}\nan older notice` };
const noWarning = (text) => assert.fail(text);
/** A pull request event of pull request 7 for its head commit, and one for a commit that a push has replaced. */
const ON_PULL = { pull_request: { number: 7, head: { sha: HEAD.sha } } };
const OLDER = `${"a".repeat(39)}c`;
const ON_OLDER = { pull_request: { number: 7, head: { sha: OLDER } } };

test("rerun starts the failed run of the pull request's own head, whatever run is newest for the branch name", () => {
  for (const conclusion of ["success", "failure"]) {
    const { t, state } = settled({ runs: [otherRun(conclusion), aRun(901)] });
    assert.deepEqual(rerun(t, CFG, signing(AUTHOR), SELF, noWarning), {
      red: false,
      said: "started run 901 of the head of #7 again",
      started: [901],
    });
    assert.deepEqual(state.started, [901]);
    // The list is asked for by the head commit and the event, never by the branch name.
    assert.deepEqual(state.lists, [
      { event: "pull_request_target", head_sha: HEAD.sha, per_page: "100", page: "1" },
    ]);
    assert.deepEqual(state.writes, []);
  }
  // A run of the same commit is another pull request's when its branch or its repository differs.
  const sameCommit = [
    aRun(903, "failure", { head_repository: { id: 62 } }),
    aRun(904, "failure", { head_branch: "patch-2" }),
    aRun(905, "failure", { event: "issue_comment" }),
    aRun(901),
  ];
  const mixed = settled({ runs: sameCommit });
  assert.deepEqual(rerun(mixed.t, CFG, RECHECK, SELF, noWarning).started, [901]);
  // A pull request whose head repository was deleted names none: the commit and the branch select.
  const gone = settled({
    runs: sameCommit,
    pull: { state: "open", head: { ...HEAD, repo: null } },
  });
  assert.deepEqual(rerun(gone.t, CFG, RECHECK, SELF, noWarning).started, [903, 901]);
  // The command logs the line and exits 0.
  const viaMain = settled({ runs: [otherRun("failure"), aRun(901)] });
  assert.deepEqual(run("rerun", RECHECK, viaMain.t, { GITHUB_RUN_ID: String(SELF) }), {
    code: 0,
    said: ["started run 901 of the head of #7 again"],
  });
});

test("rerun starts nothing while someone is left to sign, on a closed pull request or on an issue", () => {
  const idle = (options, event = RECHECK) => {
    const { t, state } = github({ runs: [aRun(901)], ...options });
    const { code, said } = run("rerun", event, t, { GITHUB_RUN_ID: String(SELF) });
    assert.equal(code, 0);
    assert.match(said.at(-1), /; nothing started$/);
    assert.deepEqual([state.started, state.writes, state.removed], [[], [], []]);
    return said.at(-1);
  };
  const left =
    "someone is left to sign on #7, or GitHub ties a commit to no account, so the check would fail again; nothing started";
  // An unsigned committer, and a committer without an account.
  assert.equal(idle({ commits: [authored("a", AUTHOR)] }), left);
  assert.equal(idle({ commits: [authored("a", KEEPER), authored("b", UNLINKED)] }), left);
  // A notice that stands is left alone while someone is left.
  const standing = github({ commits: [authored("a", AUTHOR)], comments: [NOTICE] });
  assert.equal(rerun(standing.t, CFG, RECHECK, SELF, noWarning).red, false);
  assert.deepEqual(standing.state.comments, [NOTICE]);

  const closed = { commits: [authored("a", KEEPER)], pull: { ...PULL, state: "closed" } };
  assert.equal(idle(closed), "#7 is not open; nothing started");
  const onIssue = signing(AUTHOR, { issue: { number: 7 } });
  assert.equal(idle({}, onIssue), "not a comment on a pull request; nothing started");
});

test("rerun starts every run of the head that did not pass, and reads every page of the runs", () => {
  const several = settled({
    runs: [aRun(905, "cancelled"), aRun(904, "success"), aRun(903), aRun(902, "timed_out")],
  });
  assert.deepEqual(rerun(several.t, CFG, RECHECK, SELF, noWarning), {
    red: false,
    said: "started run 905, 903, 902 of the head of #7 again",
    started: [905, 903, 902],
  });
  // Every run passed: nothing is started and nothing is written.
  const passed = settled({ runs: [aRun(904, "success")] });
  assert.deepEqual(rerun(passed.t, CFG, RECHECK, SELF, noWarning), {
    red: false,
    said: "no run of the head of #7 is left to start: each one passed or is running again",
    started: [],
  });
  // The one failed run stands on the second page.
  const many = Array.from({ length: 100 }, (_, i) => aRun(1000 + i, "success"));
  const paged = settled({ runs: [...many, aRun(901)] });
  assert.deepEqual(rerun(paged.t, CFG, RECHECK, SELF, noWarning).started, [901]);
  assert.deepEqual(
    paged.state.lists.map((asked) => asked.page),
    ["1", "2"],
  );

  // An answer that holds fewer runs than its count, or no list, ends the command with exit 1.
  const red = (answer, message) => {
    const { t, state } = settled({ runs: [aRun(901)] });
    const api = (path) => {
      if (!path.includes("/workflows/5/runs?")) return t.api(path);
      // Nothing stands after the first page.
      if (answer instanceof Error) throw answer;
      return path.endsWith("&page=1") ? answer : { ...answer, workflow_runs: [] };
    };
    const { code, said } = run("rerun", RECHECK, { ...t, api }, { GITHUB_RUN_ID: String(SELF) });
    assert.deepEqual(
      [code, said],
      [
        1,
        [
          `::error::CLA rerun could not finish — ${message}. Post the comment recheck on the pull request.`,
        ],
      ],
    );
    assert.deepEqual([state.started, state.writes], [[], []]);
  };
  red({ total_count: 2, workflow_runs: [aRun(901)] }, "1 of 2 runs were read");
  red({ message: "Not Found" }, "the runs of the CLA workflow could not be read");
  red(new Error("gh: HTTP 502"), "gh: HTTP 502");
  red({ total_count: 1, workflow_runs: [{}] }, "a run of the CLA workflow could not be read");
});

test("rerun fails closed on a read that fails, and needs the id of its own run", () => {
  const env = { GITHUB_RUN_ID: String(SELF) };
  const red = (broken, message) => {
    const { t, state } = settled({ runs: [aRun(901)] });
    const { code, said } = run("rerun", RECHECK, { ...t, ...broken(t) }, env);
    assert.equal(code, 1);
    assert.equal(
      said.at(-1),
      `::error::CLA rerun could not finish — ${message}. Post the comment recheck on the pull request.`,
    );
    assert.deepEqual(state.started, []);
  };
  const without = (part) => (t) => ({
    api: (path) => (path.includes(part) ? null : t.api(path)),
  });
  red(without("/pulls/7"), "the pull request could not be read");
  red(without(`/actions/runs/${SELF}`), "the workflow of this run could not be read");
  red(
    () => ({
      graphql: () => {
        throw new Error("gh: HTTP 502");
      },
    }),
    "gh: HTTP 502",
  );
  const { t } = settled({ runs: [aRun(901)] });
  assert.equal(run("rerun", RECHECK, t).code, 2);
  assert.equal(run("rerun", RECHECK, t, { GITHUB_RUN_ID: "seven" }).code, 2);
});

test("rerun waits for a run of the head that has not ended, ten seconds at a time", () => {
  // The run ends on the third wait, as `ending` says.
  const ending = (conclusion) => (state) => {
    if (state.waits.length === 3) Object.assign(state.runs[0], { status: "completed", conclusion });
  };
  const failed = settled({ runs: [aRun(901, null)], onWait: ending("failure") });
  assert.deepEqual(rerun(failed.t, CFG, RECHECK, SELF, noWarning).started, [901]);
  assert.deepEqual(failed.state.waits, [10_000, 10_000, 10_000]);

  const passed = settled({ runs: [aRun(901, null)], onWait: ending("success") });
  assert.deepEqual(rerun(passed.t, CFG, RECHECK, SELF, noWarning).started, []);
  assert.deepEqual(passed.state.started, []);

  // A run that never ends: red after thirty waits, nothing started and no notice.
  const never = settled({ runs: [aRun(902), aRun(901, null)] });
  assert.deepEqual(run("rerun", RECHECK, never.t, { GITHUB_RUN_ID: String(SELF) }), {
    code: 1,
    said: [
      "::error::CLA re-run was not started — run 901 of the head of #7 had not ended after 5 minutes. Post the comment recheck on the pull request once it has ended.",
    ],
  });
  assert.equal(never.state.waits.length, 30);
  assert.deepEqual([never.state.started, never.state.writes], [[], []]);
});

test("rerun keeps one notice when the head has no run or GitHub refuses the start", () => {
  const env = { GITHUB_RUN_ID: String(SELF) };
  // The newer run of the other pull request is not this head's run.
  const none = settled({ runs: [otherRun("failure")] });
  const first = run("rerun", RECHECK, none.t, env);
  assert.deepEqual(first, {
    code: 1,
    said: [
      "::error::CLA re-run could not start the check of #7 — No run of the check exists for the newest commit. Close and reopen the pull request, or push a commit to it.",
    ],
  });
  assert.deepEqual(none.state.started, []);
  assert.deepEqual(none.state.writes, [
    {
      method: "POST",
      path: `repos/${REPO}/issues/7/comments`,
      body: { body: rerunNotice(REPO, null) },
    },
  ]);
  // The same result again writes nothing more.
  assert.deepEqual(run("rerun", RECHECK, none.t, env), first);
  assert.equal(none.state.writes.length, 1);
  assert.equal(none.state.comments.length, 1);

  // GitHub refuses: the notice that stands is edited in place, with the answer cleaned.
  const answer =
    "gh: Unable to retry `this` run, ask eve@private.example or the CLA Assistant Lite bot (HTTP 403)";
  const refused = settled({
    runs: [aRun(902), aRun(901)],
    refuse: { 902: answer },
    comments: [NOTICE],
  });
  const second = run("rerun", RECHECK, refused.t, env);
  assert.equal(second.code, 1);
  assert.equal(
    second.said.at(-1),
    "::error::CLA re-run could not start the check of #7 — GitHub refused to start run 902 again and answered `gh: Unable to retry this run, ask or the CLA Assistant Lite-bot (HTTP 403)`. Close and reopen the pull request, or push a commit to it.",
  );
  // The other failed run of the head is still started.
  assert.deepEqual(refused.state.started, [902, 901]);
  assert.deepEqual(
    refused.state.writes.map((w) => [w.method, w.path]),
    [["PATCH", `repos/${REPO}/issues/comments/600`]],
  );
  const body = refused.state.comments[0].body;
  assert.equal(body, rerunNotice(REPO, { run: 902, said: answer }));
  assert.ok(body.startsWith(`${RERUN_MARKER}\n`));
  assert.ok(body.includes("closes and reopens this pull request, or pushes a commit"));
  // No address, no mention, no signing sentence, and nothing the action takes for its own comment.
  assert.ok(!body.includes("private.example") && !body.includes("@") && !body.includes(SENTENCE));
  assert.doesNotMatch(body, /.*CLA Assistant Lite bot.*/im);
  // The step that clears the action's prompts leaves the notice.
  assert.deepEqual(prompts(refused.t, CFG, 7, noWarning), { found: 0, deleted: [] });
  assert.equal(refused.state.comments.length, 1);

  // A start that fails because another run of the job started the run first is no refusal.
  const raced = settled({ runs: [aRun(901)], comments: [NOTICE] });
  const start = (path) => {
    raced.state.started.push(path);
    Object.assign(raced.state.runs[0], { status: "queued", conclusion: null });
    throw Object.assign(new Error("gh: This workflow is already running (HTTP 403)"), {
      status: 403,
    });
  };
  assert.deepEqual(rerun({ ...raced.t, start }, CFG, RECHECK, SELF, noWarning), {
    red: false,
    said: "no run of the head of #7 is left to start: each one passed or is running again",
    started: [],
  });
  assert.deepEqual(raced.state.removed, [600]);

  // With the comment turned off the result is the same and no notice is written or read.
  const off = settled({ runs: [] });
  const api = (path) => {
    if (path.includes("/comments")) throw new Error(`rerun read the comments: ${path}`);
    return off.t.api(path);
  };
  const quiet = { ...CFG, notice: false };
  assert.equal(rerun({ ...off.t, api }, quiet, RECHECK, SELF, noWarning).red, true);
  assert.deepEqual(off.state.writes, []);
  Object.assign(off.state, { runs: [aRun(901)] });
  assert.deepEqual(rerun({ ...off.t, api }, quiet, RECHECK, SELF, noWarning).started, [901]);
});
test("the notice goes when a new run of the pull request starts, and stays on a comment", () => {
  const onPull = ON_PULL;
  const said = (found, deleted) => [
    `Prompts of the CLA action on #7: ${found} found, ${deleted} deleted.`,
  ];
  // Found on the second page, and no comment of a person goes, whatever it starts with.
  const others = Array.from({ length: 100 }, (_, i) =>
    posted(i + 1, RERUN_MARKER, 0, "ada-example"),
  );
  const fresh = github({ commits: [authored("a", AUTHOR)], comments: [...others, NOTICE] });
  assert.deepEqual(run("prompts", onPull, fresh.t), { code: 0, said: said(0, 0) });
  assert.deepEqual([fresh.state.removed, fresh.state.comments.length], [[600], 100]);
  assert.deepEqual(fresh.state.writes, []);

  // It goes before the commits are read, so commits that cannot be read do not keep it.
  const unread = github({ comments: [NOTICE, posted(301, ASKING, 1)] });
  const graphql = () => {
    throw new Error("gh: HTTP 502");
  };
  assert.deepEqual(run("prompts", onPull, { ...unread.t, graphql }), {
    code: 0,
    said: ["::warning::the prompts of the CLA action were not read: gh: HTTP 502", ...said(1, 0)],
  });
  assert.deepEqual(unread.state.removed, [600]);

  // On a comment `rerun` may have just written it, and with the notice turned off nothing touches it.
  const kept = (event, env) => {
    const world = github({ commits: [authored("a", AUTHOR)], comments: [NOTICE] });
    assert.deepEqual(run("prompts", event, world.t, env), { code: 0, said: said(0, 0) });
    assert.deepEqual(world.state.comments, [NOTICE]);
  };
  kept(RECHECK);
  kept(signing(AUTHOR));
  kept(onPull, { CLA_NOTICE: "off" });

  // A removal that fails warns, the prompts are still cleared and the command exits 0.
  const stuck = github({
    commits: [authored("a", AUTHOR)],
    comments: [NOTICE, posted(301, ASKING, 1), posted(302, ASKING, 2)],
  });
  const remove = (path) => {
    if (path.endsWith("/600")) throw new Error("denied");
    stuck.t.remove(path);
  };
  assert.deepEqual(run("prompts", onPull, { ...stuck.t, remove }), {
    code: 0,
    said: ["::warning::the notice of the CLA re-run was not removed: denied", ...said(2, 1)],
  });
  assert.deepEqual(stuck.state.removed, [301]);

  // `rerun` removes it when it starts a run and when every run passed.
  for (const conclusion of ["failure", "success"]) {
    const { t, state } = settled({ runs: [aRun(901, conclusion)], comments: [NOTICE] });
    assert.equal(rerun(t, CFG, RECHECK, SELF, noWarning).red, false);
    assert.deepEqual([state.removed, state.comments], [[600], []]);
  }
  // A notice that `rerun` cannot remove or write warns and changes no result.
  const warned = [];
  const warn = (text) => warned.push(text);
  const denied = () => {
    throw new Error("denied");
  };
  const started = settled({ runs: [aRun(901)], comments: [NOTICE] });
  assert.deepEqual(
    rerun({ ...started.t, remove: denied }, CFG, RECHECK, SELF, warn).started,
    [901],
  );
  const write = () => {
    throw new Error("locked");
  };
  const none = settled({ runs: [] });
  assert.equal(rerun({ ...none.t, write }, CFG, RECHECK, SELF, warn).red, true);
  assert.deepEqual(warned, [
    "::warning::the notice of the CLA re-run was not removed: denied",
    "::warning::the notice of the CLA re-run was not written: locked",
  ]);
});

test("head passes only a run of the newest commit of the pull request, and writes nothing", () => {
  // Any write, start or delete, and any read but the one of the pull request, fails the test.
  const reading = (pull) => {
    const never = (what) => () => assert.fail(`head ${what}`);
    return {
      api: (path) => {
        assert.equal(path, `repos/${REPO}/pulls/7`);
        if (pull instanceof Error) throw pull;
        return pull;
      },
      graphql: never("read the commits"),
      write: never("wrote"),
      remove: never("deleted"),
      start: never("started a run"),
      wait: never("waited"),
    };
  };
  assert.deepEqual(run("head", ON_PULL, reading(PULL)), {
    code: 0,
    said: [`This run is a run of ${HEAD.sha}, the newest commit of #7.`],
  });
  assert.deepEqual(head(reading(PULL), CFG, ON_PULL).red, false);

  // A push has replaced the commit of the event: the line names both commits and what starts a run.
  const older = run("head", ON_OLDER, reading(PULL));
  assert.equal(older.code, 1);
  assert.equal(older.said.length, 1);
  assert.ok(
    older.said[0].startsWith(
      `::error::CLA check failed — this run is a run of commit ${OLDER}, and the newest commit of #7 is ${HEAD.sha}. `,
    ),
  );
  assert.match(older.said[0], /close and reopen the pull request, or push a commit to it/);
  // A closed pull request is judged the same way: its run can be started again too.
  assert.equal(run("head", ON_PULL, reading({ ...PULL, state: "closed" })).code, 0);
  assert.equal(run("head", ON_OLDER, reading({ ...PULL, state: "closed" })).code, 1);

  // A pull request that cannot be read, and an answer that holds no commit.
  const red = (event, pull, message) => {
    const { code, said } = run("head", event, reading(pull));
    assert.deepEqual(
      [code, said],
      [1, [`::error::CLA head could not finish — ${message}. Run the job again.`]],
    );
  };
  red(ON_PULL, new Error("gh: HTTP 502"), "gh: HTTP 502");
  for (const answer of [null, {}, { head: {} }, { head: { sha: "abc" } }, { head: { sha: 7 } }])
    red(ON_PULL, answer, "the pull request could not be read");
  // An event that names no pull request or no commit, before anything is read.
  const unread = { api: () => assert.fail("head read the pull request") };
  const event = (pull_request) => ({ pull_request });
  for (const none of [RECHECK, {}, event({ head: { sha: HEAD.sha } }), event({ number: "7" })])
    assert.deepEqual(run("head", none, unread), {
      code: 1,
      said: [
        "::error::CLA head could not finish — the event names no pull request. Run the job again.",
      ],
    });
  for (const sha of [undefined, null, "", HEAD.sha.slice(1), HEAD.sha.toUpperCase(), [HEAD.sha]])
    assert.deepEqual(run("head", event({ number: 7, head: { sha } }), unread), {
      code: 1,
      said: ["::error::CLA head could not finish — the event names no commit. Run the job again."],
    });
  assert.equal(run("head", ON_PULL, reading(PULL), { MAINTAINER: "" }).code, 2);
});

test("only a run of the newest commit removes the notice", () => {
  const said = (found, deleted) =>
    `Prompts of the CLA action on #7: ${found} found, ${deleted} deleted.`;
  const comments = [NOTICE, posted(301, ASKING, 1), posted(302, ASKING, 2)];
  const world = (options = {}) =>
    github({ commits: [authored("a", AUTHOR)], comments, ...options });

  // The run of the newest commit: the notice goes, and the older prompt with it.
  const newest = world();
  assert.deepEqual(run("prompts", ON_PULL, newest.t), { code: 0, said: [said(2, 1)] });
  assert.deepEqual(newest.state.removed, [600, 301]);

  // A run of a commit that a push has replaced: the notice stays, and the prompts are still cleared.
  const older = world();
  assert.deepEqual(run("prompts", ON_OLDER, older.t), {
    code: 0,
    said: [
      `The notice of the CLA re-run stays: this run is a run of commit ${OLDER}, and the newest commit of #7 is ${HEAD.sha}.`,
      said(2, 1),
    ],
  });
  assert.deepEqual(older.state.removed, [301]);

  // A run that cannot tell keeps the notice with a warning, and still clears the prompts.
  const kept = (event, broken, message) => {
    const { t, state } = world();
    const api = (path) => {
      if (path === `repos/${REPO}/pulls/7`) return broken(path);
      return t.api(path);
    };
    assert.deepEqual(run("prompts", event, { ...t, api }), {
      code: 0,
      said: [`::warning::the notice of the CLA re-run was kept: ${message}`, said(2, 1)],
    });
    assert.deepEqual(state.removed, [301]);
  };
  const failing = () => {
    throw new Error("gh: HTTP 502");
  };
  kept(ON_PULL, failing, "gh: HTTP 502");
  kept(ON_PULL, () => null, "the pull request could not be read");
  kept(ON_PULL, () => ({ head: {} }), "the pull request could not be read");
  const noRead = () => assert.fail("prompts read the pull request");
  kept({ pull_request: { number: 7 } }, noRead, "the event names no commit");
  kept({ pull_request: { number: 7, head: { sha: "abc" } } }, noRead, "the event names no commit");

  // The pull request is read only while a notice stands, and never on a comment or with the notice off.
  const silent = (event, options, env) => {
    const { t, state } = world(options);
    let reads = 0;
    const api = (path) => {
      if (path === `repos/${REPO}/pulls/7`) reads += 1;
      return t.api(path);
    };
    const { code, said: lines } = run("prompts", event, { ...t, api }, env);
    assert.deepEqual([code, lines.length, reads], [0, 1, 0]);
    return state.removed;
  };
  assert.deepEqual(silent(ON_OLDER, { comments: comments.slice(1) }), [301]);
  assert.deepEqual(silent(RECHECK), [301]);
  assert.deepEqual(silent(ON_PULL, {}, { CLA_NOTICE: "off" }), [301]);
});

test("what GitHub answers reaches the notice without a control character, a backtick, an address or the action's words, and cut to 200 characters", () => {
  const notice = (answer) => {
    const { t, state } = settled({ runs: [aRun(901)], refuse: { 901: answer } });
    assert.equal(rerun(t, CFG, RECHECK, SELF, noWarning).red, true);
    const body = state.comments[0].body;
    assert.equal(body, rerunNotice(REPO, { run: 901, said: answer }));
    // The pinned action looks for its comment with this pattern.
    assert.doesNotMatch(body, /.*CLA Assistant Lite bot.*/im);
    return body.split("\n").find((text) => text.startsWith("GitHub refused"));
  };
  const hidden = `Esc${String.fromCharCode(27)}ape${String.fromCharCode(0x202e)}d`;
  assert.equal(
    notice(
      // The words are looked for after the backtick is gone, and every time they occur.
      `${hidden} \`x\` cla assistant lite BOT and CLA Assistant Lite\` bot, ask eve@private.example <not closed`,
    ),
    "GitHub refused to start run 901 again and answered `Escaped x CLA Assistant Lite-bot and CLA Assistant Lite-bot, ask`.",
  );
  assert.equal(
    notice("Dee <dee@private.example"),
    "GitHub refused to start run 901 again and answered `Dee`.",
  );
  assert.equal(
    notice("<eve@private.example>"),
    "GitHub refused to start run 901 again and answered `no reason given`.",
  );
  assert.equal(
    notice("y".repeat(300)),
    `GitHub refused to start run 901 again and answered \`${"y".repeat(200)}\`.`,
  );
});

test("a Co-authored-by line has no effect, whoever it names", () => {
  // Ada wrote the commit and has signed. Its lines name Bea, who has not, and a tool.
  const world = () =>
    github({
      commits: [coauthored("a", AUTHOR)],
      signed: [entryOf(AUTHOR)],
      runs: [aRun(901)],
      comments: [posted(301, ASKING, 1)],
    });
  const env = { GITHUB_RUN_ID: String(SELF) };
  // The failed check starts again, although Bea has not signed.
  const again = world();
  assert.deepEqual(run("rerun", RECHECK, again.t, env), {
    code: 0,
    said: ["started run 901 of the head of #7 again"],
  });
  // Bea's signing comment records nobody.
  const signed = world();
  assert.deepEqual(run("sign", signing(BEA), signed.t), {
    code: 0,
    said: ["bea-example is not an unsigned committer of #7; nothing recorded"],
  });
  // No committer is left to sign, so the prompt goes, on either event.
  const cleared = [world(), world()];
  assert.equal(run("prompts", { pull_request: { number: 7 } }, cleared[0].t).code, 0);
  assert.equal(run("prompts", RECHECK, cleared[1].t).code, 0);
  for (const { state } of cleared) assert.deepEqual(state.removed, [301]);
  // No command posted or edited a comment, and none wrote the record.
  for (const { state } of [again, signed, ...cleared]) assert.deepEqual(state.writes, []);
});

test("sign and rerun fail closed, and a record that does not exist holds no signer", () => {
  const env = { GITHUB_RUN_ID: String(SELF) };
  const commits = [authored("a", AUTHOR)];
  const events = { sign: signing(AUTHOR), rerun: RECHECK };
  const again = {
    sign: "Post the comment again.",
    rerun: "Post the comment recheck on the pull request.",
  };
  const failing = () => {
    throw new Error("gh: HTTP 502");
  };
  const answer = (list) => ({ data: { repository: { pullRequest: { commits: list } } } });
  for (const mode of ["sign", "rerun"]) {
    const red = (options, broken = {}, message = "") => {
      const { t, state } = github({ commits, runs: [aRun(901)], ...options });
      const { code, said } = run(mode, events[mode], { ...t, ...broken }, env);
      assert.equal(code, 1);
      assert.ok(said.at(-1).startsWith(`::error::CLA ${mode} could not finish — ${message}`));
      assert.ok(said.at(-1).endsWith(`. ${again[mode]}`));
      assert.deepEqual([state.writes, state.started], [[], []]);
    };
    red({}, { graphql: failing }, "gh: HTTP 502");
    red({}, { api: failing }, "gh: HTTP 502");
    // GitHub names more commits than it answered with.
    const short = () => answer({ totalCount: 101, nodes: commits });
    red({}, { graphql: short }, "1 of 101 commits were read");
    red({}, { graphql: () => answer({ totalCount: 1, nodes: [{}] }) }, "a commit could not be");
    red({ record: "not json" }, {}, "the signature record could not be parsed");
    red({ record: '{"signedContributors":{}}' }, {}, "the signature record could not be parsed");
  }

  // A record that does not exist holds no signer: Ada is still asked.
  const missing = github({ commits, runs: [aRun(901)], record: "missing" });
  const { code, said } = run("rerun", RECHECK, missing.t, env);
  assert.equal(code, 0);
  assert.match(said.at(-1), /^someone is left to sign on #7.*; nothing started$/);
  assert.deepEqual(missing.state.started, []);

  // A command that the tool does not have, the removed `check` included, ends with the usage.
  const { t } = github({ commits });
  assert.equal(run("check", { pull_request: { number: 7 } }, t).code, 2);
  assert.equal(run("neither", events.sign, t).code, 2);
  assert.equal(run("sign", events.sign, t, { MAINTAINER: "" }).code, 2);
});
