// Acceptance tests for the fail-closed annotation's SDK-result line
// (docs/decisions/0004): the 429 that killed PR #3503's five runs
// reads as a session limit with its reset time, a 401 as a rejected token, any
// other red keeps the step's own guidance, and no file / unreadable text / a
// result-less transcript still yields one line — the caller embeds the line in
// `::error::`, which a second line would break.
import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "./review-result-summary.mjs";

const INIT = '{"type":"system","subtype":"init","tools":["Read","mcp__graphify__query"]}';
const ASSISTANT = '{"type":"assistant","message":{"role":"assistant","content":[]}}';
const result = (fields) => `{"type":"result",${fields}}`;
const transcript = (...messages) => `[${[INIT, ASSISTANT, ...messages].join(",")}]`;

// The retry attempt of run 33949728839, field for field.
const RATE_LIMITED = transcript(
  result(
    '"subtype":"success","is_error":true,"error":"rate_limit","api_error_status":429,"num_turns":1,"duration_ms":242,"result":"You\'ve hit your session limit · resets 7am (UTC)"',
  ),
);

test("429: the line names the error, the status, the reset text and the wait reading, on one line", () => {
  const line = summarize(RATE_LIMITED);
  for (const token of ["rate_limit", "429", "resets 7am (UTC)", "reading: session/rate limit"]) {
    assert.ok(line.includes(token), `${token} missing from: ${line}`);
  }
  assert.doesNotMatch(line, /[\r\n]/);
});

test("401 reads as a rejected token; a max-turns red and a normal PASS carry no reading", () => {
  const rejected = summarize(
    transcript(
      result(
        '"subtype":"success","is_error":true,"error":"authentication_failed","api_error_status":401,"num_turns":1',
      ),
    ),
  );
  assert.ok(rejected.includes("reading: the token was rejected"), rejected);
  assert.ok(!rejected.includes("reading: session"), rejected);
  const starved = summarize(
    transcript(
      result('"subtype":"error_max_turns","is_error":true,"num_turns":80,"duration_ms":901234'),
    ),
  );
  assert.ok(starved.includes("error_max_turns"), starved);
  assert.ok(!starved.includes("reading:"), starved);
  const passed = summarize(
    transcript(result('"subtype":"success","is_error":false,"num_turns":12,"result":"PASS"')),
  );
  assert.ok(!passed.includes("reading:"), passed);
});

test("result text: control characters flatten, the cap is 120 code points, non-ASCII survives", () => {
  const long = `a\nb\rc\td${"x".repeat(200)}`;
  const line = summarize(
    transcript(result(`"subtype":"success","is_error":true,"result":${JSON.stringify(long)}`)),
  );
  assert.doesNotMatch(line, /[\r\n\t]/);
  const text = /result '(.*)'/.exec(line)[1];
  assert.equal([...text].length, 120);
  const dotted = summarize(
    transcript(result('"subtype":"success","is_error":true,"result":"limit · resets 7am"')),
  );
  assert.ok(dotted.includes("limit · resets 7am"), dotted);
});

test("no execution file, unreadable JSON, not a message array, no result message: one line each", () => {
  const cases = [
    [undefined, "last SDK result: unavailable (no execution file)"],
    ["[{", "last SDK result: unavailable (unreadable JSON)"],
    ['{"type":"result"}', "last SDK result: unavailable (not a message array)"],
    [transcript(), "last SDK result: none (2 messages, model never returned a result)"],
  ];
  for (const [text, expected] of cases) {
    assert.equal(summarize(text), expected);
  }
});

const withDenials = (fields) =>
  JSON.stringify([{ type: "result", subtype: "error_max_turns", ...fields }]);

test("denials distinguish missing, invalid, empty and incomplete entries without printing names or inputs", () => {
  assert.match(summarize(withDenials({})), /permission_denials missing$/);
  for (const value of [null, {}, "secret", 3]) {
    assert.match(
      summarize(withDenials({ permission_denials: value })),
      /permission_denials invalid$/,
    );
  }
  assert.match(summarize(withDenials({ permission_denials: [] })), /permission_denials 0$/);
  const line = summarize(
    withDenials({
      permission_denials: [
        { tool_name: "Bash", tool_input: { command: "private-command-secret" } },
        { tool_name: "Bash", tool_input: { command: "private-path-secret" } },
        { tool_name: "Skill" },
        { tool_name: "unknown\n::error::secret" },
        { tool_name: "mcp__private_customer__secret" },
        {},
        null,
        { tool_name: 7 },
      ],
    }),
  );
  assert.match(line, /permission_denials 8 \[Bash:2,Skill:1,other:2,missing-name:1,invalid:2\]$/);
  assert.doesNotMatch(line, /secret|private|::error::|[\r\n\t]/);
});

test("denial aggregation is bounded and uses only the final SDK result", () => {
  const denials = Array.from({ length: 1000 }, (_, i) => ({
    tool_name: `untrusted-${i}${"x".repeat(500)}`,
  }));
  const line = summarize(withDenials({ permission_denials: denials }));
  assert.match(line, /permission_denials 1000 \[other:1000\]$/);
  assert.ok([...line.slice(line.indexOf("permission_denials"))].length <= 320);
  const final = summarize(
    JSON.stringify([
      { type: "result", permission_denials: denials },
      { type: "assistant", permission_denials: denials },
      { type: "result", permission_denials: [{ tool_name: "Agent" }] },
    ]),
  );
  assert.match(final, /permission_denials 1 \[Agent:1\]$/);
  assert.doesNotMatch(final, /other:1000/);
});
