import cases from "../../../packages/evals/src/golden-actor-quality.json";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actorArguments,
  actorConfig,
  actorEnvironment,
  runActorTurn,
} from "./testing/quality-actor-process";
import { actorEnding } from "./testing/quality-actor-result";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "actor-process-test-"));
  roots.push(root);
  const actor = actorConfig(root, "C1", "http://127.0.0.1:1/mcp", "synthetic-mcp-secret");
  const init = {
    type: "system",
    subtype: "init",
    session_id: actor.sessionId,
    tools: ["mcp__party__read"],
    mcp_servers: [{ name: "party", status: "connected" }],
  };
  return {
    actor,
    init,
    options: {
      actor,
      model: "opus",
      resume: false,
      prompt: "Synthetic purpose",
      command: process.execPath,
      oauth: "synthetic-oauth-secret",
      tools: ["read"],
      remaining: 2,
      timeoutMs: 1000,
      signal: new AbortController().signal,
      onResponse: () => {},
    },
  };
}
const output = (events: unknown[]) =>
  `process.stdout.write(${JSON.stringify(`${events.map((e) => JSON.stringify(e)).join("\n")}\n`)});`;
const script = (body: string) => [
  "-e",
  `process.stdin.once('end',()=>{${body}});process.stdin.resume();`,
];
describe("isolated actor process", () => {
  it("inherits only explicit OAuth and runtime paths; separates session roots", () => {
    const { actor } = fixture();
    expect(Object.keys(actorEnvironment(actor.config, "synthetic"))).toEqual([
      "PATH",
      "LANG",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]);
    const args = actorArguments(actor, "opus", true, 3);
    expect(args).toContain("--strict-mcp-config");
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual([
      "--tools",
      "",
    ]);
    expect(
      args.slice(args.indexOf("--setting-sources"), args.indexOf("--setting-sources") + 2),
    ).toEqual(["--setting-sources", ""]);
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--no-chrome");
    expect(args).not.toContain("--safe-mode");
    expect(args).not.toContain("--bare");
    expect(args.slice(-2)).toEqual(["--resume", actor.sessionId]);
    expect(fixture().actor.config).not.toBe(actor.config);
  });
  it("counts response identities once across split assistant blocks", async () => {
    const { init, options } = fixture();
    let responseCount = 0;
    const result = await runActorTurn({
      ...options,
      onResponse: () => {
        responseCount++;
      },
      arguments: script(
        `${output([
          init,
          { type: "assistant", message: { id: "a", content: [{ type: "thinking" }] } },
          {
            type: "assistant",
            message: { id: "a", content: [{ type: "tool_use", name: "mcp__party__read" }] },
          },
          { type: "rate_limit_event", status: "allowed" },
          { type: "result", subtype: "success", is_error: false },
        ])}process.stderr.write("quota notification");`,
      ),
    });
    expect(result).toMatchObject({
      status: "success",
      responses: 1,
      responseEvents: 2,
      internalTools: 0,
      usage: "unknown",
    });
    expect(responseCount).toBe(1);
  });
  it("rejects an inherited tool, internal invocation, or missing response identity", async () => {
    expect(cases.map((c) => c.id)).toEqual([
      "available-service",
      "inherited-surface",
      "internal-call",
      "provider-call",
      "provider-fallback",
      "unknown-container",
      "missing-identity",
    ]);
    for (const sample of cases) {
      const { init, options } = fixture();
      const result = await runActorTurn({
        ...options,
        arguments: script(
          output([init, sample.event, { type: "result", subtype: "success", is_error: false }]),
        ),
      });
      expect(result).toMatchObject({ status: sample.status, internalTools: sample.internalTools });
    }
  });
  it("refuses a turn whose offered tools are not exactly the selected ones", async () => {
    const success = { type: "result", subtype: "success", is_error: false, result: "{}" };
    for (const [selected, offered, diagnosis, status] of [
      [["read"], ["mcp__party__read"], false, "success"],
      [["read"], ["mcp__party__read", "Bash"], false, "isolation_failure"],
      [["read"], ["mcp__party__unexpected"], false, "isolation_failure"],
      [["read"], [], false, "isolation_failure"],
      [[], [], true, "success"],
      [[], ["Bash"], true, "isolation_failure"],
    ] as const) {
      const { init, options } = fixture();
      const result = await runActorTurn({
        ...options,
        tools: [...selected],
        ...(diagnosis ? { diagnosis: { onResult: () => {} } } : {}),
        arguments: script(
          output([
            { ...init, tools: offered, ...(diagnosis ? { mcp_servers: [] } : {}) },
            {
              type: "assistant",
              message: { id: "answered", content: [{ type: "text", text: "{}" }] },
            },
            success,
          ]),
        ),
      });
      expect(result.status).toBe(status);
    }
  });
  it("bounds output and reaps descendants holding pipes", async () => {
    const { options } = fixture();
    expect(
      (
        await runActorTurn({
          ...options,
          maxOutputBytes: 20,
          arguments: script('process.stdout.write("x".repeat(100));'),
        })
      ).status,
    ).toBe("output_limit");
    const result = await runActorTurn({
      ...options,
      timeoutMs: 100,
      arguments: script(
        'require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"}); process.exit(0);',
      ),
    });
    expect(result.status).toBe("child_timeout");
  });
  it("ends a stopped turn whose descendant outlived the first signal", async () => {
    // Under load the signal can arrive while the child is starting a process
    // that is not in its group yet. Dropping the first signal states that case.
    const { options } = fixture();
    const kill = process.kill.bind(process);
    let dropped = false;
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (!dropped && pid < 0 && signal === "SIGKILL") {
        dropped = true;
        return true;
      }
      return kill(pid, signal);
    });
    try {
      const result = await runActorTurn({
        ...options,
        timeoutMs: 100,
        arguments: script(
          'require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"}); process.exit(0);',
        ),
      });
      expect(dropped).toBe(true);
      expect(result.status).toBe("child_timeout");
    } finally {
      spy.mockRestore();
    }
  });
  it("starts nothing after a spent budget or without authentication", async () => {
    const { options } = fixture();
    let processStartCount = 0;
    const onProcess = () => {
      processStartCount++;
    };
    expect((await runActorTurn({ ...options, onProcess, remaining: 0 })).status).toBe(
      "budget_stop",
    );
    expect((await runActorTurn({ ...options, onProcess, oauth: "" })).status).toBe("unconfigured");
    expect(processStartCount).toBe(0);
  });
  it("stops unknown executables, failed authentication and quota without inventing success", async () => {
    const { options } = fixture();
    expect(
      (await runActorTurn({ ...options, command: join(options.actor.cwd, "absent") })).status,
    ).toBe("provider_failure");
    for (const [message, status] of [
      ["authentication failed", "authentication_failure"],
      ["quota exceeded", "quota"],
    ]) {
      expect(
        (
          await runActorTurn({
            ...options,
            arguments: script(`process.stderr.write(${JSON.stringify(message)});process.exit(1)`),
          })
        ).status,
      ).toBe(status);
    }
  });
  it("names how each turn ended, by its cause", async () => {
    const { init, options } = fixture();
    const assistant = (content: unknown[], extra: object = {}) => ({
      type: "assistant",
      ...extra,
      message: { id: "response", content },
    });
    const text = [{ type: "text", text: "Synthetic stream text that must not be kept" }];
    const errorResult = (extra: object) => ({ type: "result", is_error: true, ...extra });
    for (const [body, status, ending] of [
      // The child closed with no result event.
      ["process.exit(3);", "provider_failure", "exit:3"],
      [`${output([init])}process.kill(process.pid,"SIGTERM");`, "provider_failure", "exit:sigterm"],
      // A result event arrived: its subtype, then the stream's own error category.
      [
        `${output([init, assistant(text, { error: "invalid_request" }), errorResult({ subtype: "error_during_execution" })])}process.exit(1);`,
        "provider_failure",
        "result:error_during_execution:invalid_request",
      ],
      [
        `${output([init, assistant(text), errorResult({ subtype: "success", result: "Prompt is too long" })])}process.exit(1);`,
        "provider_failure",
        "result:success:prompt_too_long",
      ],
      [
        `${output([init, errorResult({ subtype: "error_max_turns" })])}process.exit(1);`,
        "budget_stop",
        "result:error_max_turns",
      ],
      [
        output([init, { type: "result", subtype: "success", is_error: false }]),
        "success",
        "result:success",
      ],
      // The supervisor ended the child.
      [
        `${output([init, assistant([{ type: "fallback" }])])}setInterval(()=>{},1000);`,
        "provider_failure",
        "stopped:fallback-block",
      ],
      [
        `${output([init, assistant([{ type: "server_tool_use" }])])}setInterval(()=>{},1000);`,
        "isolation_failure",
        "stopped:isolation_failure",
      ],
      [
        'process.stdout.write("not a stream\\n");setInterval(()=>{},1000);',
        "invalid_stream",
        "stopped:invalid_stream",
      ],
    ] as const) {
      const result = await runActorTurn({ ...options, arguments: script(body) });
      expect([result.status, result.ending]).toEqual([status, ending]);
    }
    // The child closes its input before the prompt is written whole.
    const early = await runActorTurn({
      ...options,
      prompt: "x".repeat(8 * 1024 * 1024),
      arguments: ["-e", 'require("node:fs").closeSync(0);setInterval(()=>{},1000);'],
    });
    expect([early.status, early.ending]).toEqual(["provider_failure", "stopped:stdin-closed"]);
    const absent = await runActorTurn({ ...options, command: join(options.actor.cwd, "absent") });
    expect([absent.status, absent.ending]).toEqual(["provider_failure", "stopped:spawn-error"]);
    const timed = await runActorTurn({
      ...options,
      timeoutMs: 100,
      arguments: script("setInterval(()=>{},1000);"),
    });
    expect(timed.ending).toBe("stopped:child_timeout");
    // A turn that spawned nothing has no ending to name.
    expect((await runActorTurn({ ...options, oauth: "" })).ending).toBeUndefined();
  });
  it("property: whatever the stream and the process supply, the ending stays inside its grammar", () => {
    const anything = fc.oneof(fc.string(), fc.integer(), fc.constant(null), fc.constant(undefined));
    fc.assert(
      fc.property(
        fc.option(fc.string(), { nil: undefined }),
        fc.option(fc.record({ subtype: anything, category: anything }), { nil: undefined }),
        fc.oneof(fc.integer(), fc.string(), fc.constant(null)),
        (stopped, result, exit) => {
          const ending = actorEnding({ stopped, result, exit });
          expect(ending).toMatch(
            /^(stopped:[a-z0-9_-]{1,40}|result:[a-z0-9_-]{1,40}(:[a-z0-9_-]{1,40})?|exit:[a-z0-9_-]{1,40})$/,
          );
        },
      ),
    );
    expect(actorEnding({ result: { subtype: "error: sk-secret text" }, exit: 1 })).toBe(
      "result:other",
    );
    expect(actorEnding({ exit: null })).toBe("exit:other");
  });
  it("classifies the fixed CLI's authentication error even when its result subtype says success", async () => {
    const { init, options } = fixture();
    const result = await runActorTurn({
      ...options,
      arguments: script(
        `${output([init, { type: "assistant", error: "authentication_failed", message: { id: "failed-response", content: [{ type: "text", text: "Synthetic rejected credential" }] } }, { type: "result", subtype: "success", is_error: true }])}process.exit(1);`,
      ),
    });
    expect(result.status).toBe("authentication_failure");
  });
});
