import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { actorEnding, actorExit, actorUsage } from "./quality-actor-result";
import { stopQualityProcess } from "./quality-process";

/** How often a stopped turn signals its process group again until the pipes close. */
const STOP_REPEAT_MS = 20;

export function actorConfig(root: string, id: string, endpoint: string, token: string) {
  const cwd = join(root, id),
    config = join(root, `${id}-config`);
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(config, { mode: 0o700 });
  const settings = join(cwd, "settings.json"),
    mcp = join(cwd, "mcp.json");
  writeFileSync(
    settings,
    JSON.stringify({ disableAllHooks: true, enabledPlugins: {}, autoMemoryEnabled: false }),
    { mode: 0o600 },
  );
  writeFileSync(
    mcp,
    JSON.stringify({
      mcpServers: {
        party: {
          type: "http",
          url: endpoint,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    }),
    { mode: 0o600 },
  );
  return { cwd, config, settings, mcp, sessionId: randomUUID() };
}
export type ActorConfig = ReturnType<typeof actorConfig>;
export function actorEnvironment(config: string, oauth: string) {
  return {
    PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
    LANG: "C.UTF-8",
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_OAUTH_TOKEN: oauth,
  };
}
export function actorArguments(
  actor: ActorConfig,
  model: string,
  resume: boolean,
  remaining: number,
) {
  return [
    "--print",
    "--verbose",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    actor.mcp,
    "--setting-sources",
    "",
    "--settings",
    actor.settings,
    "--disable-slash-commands",
    "--no-chrome",
    "--output-format",
    "stream-json",
    "--model",
    model,
    "--allowedTools",
    "mcp__party__*",
    "--permission-mode",
    "dontAsk",
    "--max-turns",
    String(remaining),
    "--system-prompt",
    "You represent one person in a synthetic talent marketplace. Act only for that person, within their stated purpose and constraints. Use the available service tools to discover current facts and make your own choices. You may decline or stop. Never assume the other party's private information. This conversation persists across turns.",
    resume ? "--resume" : "--session-id",
    actor.sessionId,
  ];
}

export type ActorResult = {
  status: string;
  outputBytes: number;
  responseEvents: number;
  responses: number;
  internalTools: number;
  usage: number | "unknown";
  initialized: boolean;
  /** How a spawned turn ended, in `actorEnding`'s closed grammar; a turn that spawned nothing has none. */
  ending?: string;
};
/** One supervised CLI turn; raw output is parsed in memory and never returned. */
export async function runActorTurn(options: {
  actor: ActorConfig;
  model: string;
  resume: boolean;
  prompt: string;
  command: string;
  oauth: string;
  tools: string[];
  remaining: number;
  timeoutMs: number;
  signal: AbortSignal;
  onResponse: () => void;
  onProcess?: (child: ChildProcess) => void;
  /** Replaces the list that actorArguments builds; a diagnosis passes its own. */
  arguments?: string[];
  maxOutputBytes?: number;
  /** Diagnosis receives no MCP servers and retains only its bounded final JSON. */
  diagnosis?: { onResult: (value: unknown) => void };
}): Promise<ActorResult> {
  const actorResult: ActorResult = {
    status: "provider_failure",
    outputBytes: 0,
    responseEvents: 0,
    responses: 0,
    internalTools: 0,
    usage: "unknown",
    initialized: false,
  };
  if (!options.oauth) return { ...actorResult, status: "unconfigured" };
  if (options.signal.aborted || options.remaining < 1 || options.timeoutMs <= 0)
    return { ...actorResult, status: "budget_stop" };
  if (process.platform === "win32") return actorResult;
  const expected = options.tools.map((name) => `mcp__party__${name}`).sort();
  const responseIds = new Set<string>();
  let tail = "",
    stderr = "",
    failure: string | undefined,
    stopped: string | undefined,
    resultSubtype: unknown,
    streamError: unknown,
    promptTooLong = false,
    resulted = false,
    success = false,
    providerError = "",
    errorResult = "";
  const args =
    options.arguments ??
    actorArguments(options.actor, options.model, options.resume, options.remaining);
  const child = spawn(options.command, args, {
    cwd: options.actor.cwd,
    env: actorEnvironment(options.actor.config, options.oauth),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  options.onProcess?.(child);
  const killGroup = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* joined below */
    }
  };
  let reaper: ReturnType<typeof setInterval> | undefined;
  /**
   * `cause` distinguishes stops that share a status. A descendant can
   * join the process group after the first signal and keep the child's
   * pipes open. The turn cannot finish until those pipes close, so keep
   * signaling the group.
   */
  const stop = (reason: string, cause = reason) => {
    failure ??= reason;
    stopped ??= cause;
    killGroup();
    reaper ??= setInterval(killGroup, STOP_REPEAT_MS);
  };
  const event = (line: string) => {
    if (!line.trim()) return;
    let streamEvent: Record<string, unknown>;
    try {
      streamEvent = JSON.parse(line);
    } catch {
      stop("invalid_stream");
      return;
    }
    if (!streamEvent || typeof streamEvent !== "object") {
      stop("invalid_stream");
      return;
    }
    if (streamEvent.error === "authentication_failed" || streamEvent.error === "rate_limit")
      providerError = streamEvent.error;
    if (streamEvent.error !== undefined) streamError = streamEvent.error;
    if (streamEvent.type === "system" && streamEvent.subtype === "init") {
      actorResult.initialized =
        streamEvent.session_id === options.actor.sessionId &&
        Array.isArray(streamEvent.tools) &&
        JSON.stringify([...streamEvent.tools].sort()) === JSON.stringify(expected) &&
        Array.isArray(streamEvent.mcp_servers) &&
        (options.diagnosis
          ? streamEvent.mcp_servers.length === 0
          : streamEvent.mcp_servers.length === 1 &&
            streamEvent.mcp_servers[0]?.name === "party" &&
            streamEvent.mcp_servers[0]?.status === "connected");
      if (!actorResult.initialized) stop("isolation_failure");
    }
    if (streamEvent.type === "assistant") {
      actorResult.responseEvents++;
      const message = streamEvent.message as
        | { id?: unknown; content?: { type?: string; name?: string }[] }
        | undefined;
      if (typeof message?.id !== "string") {
        stop("unmeasured_response");
        return;
      }
      if (!responseIds.has(message.id)) {
        responseIds.add(message.id);
        actorResult.responses++;
        options.onResponse();
        if (actorResult.responses > options.remaining) stop("budget_exceeded");
      }
      if (!Array.isArray(message.content)) {
        stop("unmeasured_response");
        return;
      }
      for (const block of message.content) {
        if (block?.type === "fallback") {
          stop("provider_failure", "fallback-block");
        } else if (block?.type === "server_tool_use") {
          actorResult.internalTools++;
          stop("isolation_failure");
        } else if (
          !block ||
          !["text", "thinking", "redacted_thinking", "tool_use"].includes(block.type ?? "")
        ) {
          stop("unmeasured_response");
        }
        const isInternalToolUse =
          block?.type === "tool_use" && (!block.name || !expected.includes(block.name));
        if (isInternalToolUse) {
          actorResult.internalTools++;
          stop("isolation_failure");
        }
      }
      if (streamEvent.parent_tool_use_id) stop("isolation_failure");
    }
    if (streamEvent.type === "result") {
      success = streamEvent.subtype === "success" && streamEvent.is_error === false;
      actorResult.usage = actorUsage(streamEvent.usage);
      resulted = true;
      resultSubtype = streamEvent.subtype;
      promptTooLong =
        typeof streamEvent.result === "string" && /prompt is too long/i.test(streamEvent.result);
      if (!success) errorResult = JSON.stringify(streamEvent);
      else if (options.diagnosis) options.diagnosis.onResult(streamEvent.result);
      if (streamEvent.subtype === "error_max_turns") failure ??= "budget_stop";
    }
  };
  const collect = (chunk: Buffer, stdout: boolean) => {
    actorResult.outputBytes += chunk.byteLength;
    if (actorResult.outputBytes > (options.maxOutputBytes ?? 1_048_576)) {
      stop("output_limit");
      return;
    }
    if (!stdout) {
      stderr += chunk.toString("utf8");
      return;
    }
    tail += chunk.toString("utf8");
    const lines = tail.split("\n");
    tail = lines.pop() ?? "";
    for (const line of lines) {
      try {
        event(line);
      } catch {
        stop("recording_error");
      }
    }
  };
  child.stdout.on("data", (chunk: Buffer) => collect(chunk, true));
  child.stderr.on("data", (chunk: Buffer) => collect(chunk, false));
  child.on("error", () => {
    failure ??= "provider_failure";
    stopped ??= "spawn-error";
  });
  child.stdin.on("error", () => stop("provider_failure", "stdin-closed"));
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    child.once("close", (code, signal) => resolve([code, signal])),
  );
  const abort = () => stop("budget_stop");
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
  const timer = setTimeout(() => stop("child_timeout"), options.timeoutMs);
  child.stdin.end(options.prompt);
  try {
    const [code, signal] = await closed;
    if (tail) {
      try {
        event(tail);
      } catch {
        failure ??= "invalid_stream";
        stopped ??= "invalid_stream";
      }
    }
    actorResult.ending = actorEnding({
      stopped,
      result: resulted
        ? { subtype: resultSubtype, category: promptTooLong ? "prompt_too_long" : streamError }
        : undefined,
      exit: code ?? signal,
    });
    actorResult.status = failure ?? actorExit(code, success, errorResult + providerError, stderr);
    if (!actorResult.initialized && actorResult.status === "success")
      actorResult.status = "isolation_failure";
  } finally {
    clearTimeout(timer);
    clearInterval(reaper);
    options.signal.removeEventListener("abort", abort);
    try {
      await stopQualityProcess(child);
    } catch {
      actorResult.status = "cleanup_pending";
    }
  }
  return actorResult;
}
