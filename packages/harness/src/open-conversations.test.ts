// Paging and answer shapes of the two reads in open-conversations.ts, with the
// read injected. What the stack driver does with them is automerge-stack.test.mjs's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openConversations, requiresResolution } from "./open-conversations.ts";

const REPO = "acme/widgets";
const threads = (resolved: unknown[], endCursor: string | null = null, hasNextPage = false) => ({
  reviewThreads: {
    nodes: resolved.map((isResolved) => ({ isResolved, isOutdated: true })),
    pageInfo: { hasNextPage, endCursor },
  },
});
const answer = (repository: unknown) => ({ data: { repository } });

/** Answers one page per read and keeps the fields of each. */
function pages(...answers: unknown[]) {
  const asked: Record<string, string>[] = [];
  const read = (fields: Record<string, string>) => {
    asked.push(fields);
    assert.ok(asked.length <= answers.length, "a read past the last page");
    return answers[asked.length - 1];
  };
  return { asked, read };
}

test("unresolved threads count per pull request, outdated or not, and one without any is left out", () => {
  const { asked, read } = pages(
    answer({ pr35: threads([true]), pr36: threads([false, true, false]), pr37: threads([]) }),
  );
  assert.deepEqual(openConversations(REPO, [35, 36, 37], read), [{ number: 36, open: 2 }]);
  assert.equal(asked[0]?.owner, "acme");
  assert.equal(asked[0]?.name, "widgets");
  for (const number of [35, 36, 37])
    assert.match(
      asked[0]?.query ?? "",
      new RegExp(`pr${number}: pullRequest\\(number: ${number}\\)`),
    );
});

test("a second page is counted: only its pull request is asked again, after the first page's cursor", () => {
  const { asked, read } = pages(
    answer({ pr35: threads([false]), pr36: threads([true], "c1", true) }),
    answer({ pr36: threads([false], "c2") }),
  );
  assert.deepEqual(openConversations(REPO, [35, 36], read), [
    { number: 35, open: 1 },
    { number: 36, open: 1 },
  ]);
  assert.doesNotMatch(asked[0]?.query ?? "", /after:/);
  assert.match(asked[1]?.query ?? "", /pr36: .*first: 100, after: "c1"/);
  assert.doesNotMatch(asked[1]?.query ?? "", /pr35/);
});

test("an answer that is not every layer's complete page is an error, never none open", () => {
  const broken: [string, unknown[]][] = [
    ["a missing layer", [answer({ pr35: threads([]) })]],
    ["a layer that is null", [answer({ pr35: threads([]), pr36: null })]],
    ["no repository", [answer(null)]],
    ["a missing isResolved", [answer({ pr35: threads([]), pr36: threads([undefined]) })]],
    ["more without a cursor", [answer({ pr35: threads([]), pr36: threads([], null, true) })]],
    [
      "more with the cursor already used",
      [
        answer({ pr35: threads([]), pr36: threads([], "c1", true) }),
        answer({ pr36: threads([], "c1", true) }),
      ],
    ],
  ];
  for (const [what, answers] of broken)
    assert.throws(
      () => openConversations(REPO, [35, 36], pages(...answers).read),
      /^GitHubReadError: GitHub response unreadable for graphql \(/,
      what,
    );
});

test("resolution is required when any pull_request rule of the branch says so, and a rule that does not say is an error", () => {
  const rule = (parameters?: unknown) => ({ type: "pull_request", parameters });
  const on = rule({ required_review_thread_resolution: true });
  const off = rule({ required_review_thread_resolution: false });
  const asked: string[] = [];
  const required = (rules: unknown, branch: string | undefined = "main") =>
    requiresResolution(REPO, branch, (path) => {
      asked.push(path);
      return rules;
    });
  assert.equal(required([{ type: "deletion" }, off, on], "release/1"), true);
  assert.equal(required([{ type: "deletion" }, off]), false);
  assert.equal(required([]), false);
  assert.match(asked[0] ?? "", /^repos\/acme\/widgets\/rules\/branches\/release%2F1\?/);
  for (const rules of [{ message: "Not Found" }, [rule()], [on, rule({})], [{}]])
    assert.throws(
      () => required(rules),
      /unreadable for repos\/acme\/widgets\/rules\/branches\/main/,
    );
  assert.throws(() => requiresResolution(REPO, undefined, () => []), /no base branch/);
});
