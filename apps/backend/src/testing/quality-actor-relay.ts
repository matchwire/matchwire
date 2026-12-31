import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import type { CallToolResult, ListToolsResult } from "@modelcontextprotocol/client";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Server } from "@modelcontextprotocol/server";
import express from "express";
import { listenForTests } from "./listen-for-tests";
import { dailyScene, sceneRow, type SceneId } from "./quality-actor-scenes";
import { isInterestPersistingCall, supportedCheck } from "./quality-admission";
import { boundedConnection } from "./quality-authority-checks";
import { DELIVERY_CHECKS, deliveryCause } from "./quality-delivery-checks";
import { withdrawalCheck, withdrawalRead } from "./quality-material-checks";
import { notRetroactiveCall, ownDecisionCall } from "./quality-own-decision-checks";
import type { PartyWorld } from "./quality-party-world";
import {
  actionSchema,
  candidacyDetailTools,
  candidacyListTools,
  semanticKeys,
  slotCaptureTools,
  type Bindings,
  type LogicalReference,
  type QualityRecord,
  type RecordedAction,
} from "./quality-record";
import type { recordingSession } from "./quality-record-runtime";

export function bindActorArguments(input: Record<string, unknown>, refs: Bindings) {
  const args = structuredClone(input),
    bindings: RecordedAction["bindings"] = [];
  const bind = (value: unknown, path: (string | number)[], kind: LogicalReference["kind"]) => {
    const match = [...refs].find(([, ref]) => ref.kind === kind && ref.value === value);
    if (!match) throw new Error("unknown logical reference");
    bindings.push({ path, ref: { name: match[0], kind } });
    return null;
  };
  const visit = (value: Record<string, unknown> | unknown[], path: (string | number)[]) => {
    for (const [key, item] of Object.entries(value)) {
      const pathKey = Array.isArray(value) ? Number(key) : key;
      const next = [...path, pathKey];
      const kind = semanticKeys[key];
      if (key === "assigneePersonId" && item === null) continue;
      if (kind)
        (value as Record<string, unknown>)[key] = Array.isArray(item)
          ? item.map((v, i) => bind(v, [...next, i], kind))
          : bind(item, next, kind);
      else if (item && typeof item === "object") visit(item as Record<string, unknown>, next);
    }
  };
  visit(args, []);
  return { args, bindings };
}

/** Enumerate only response paths already admitted by the existing record reader. */
export function actorCaptures(tool: string, content: Record<string, unknown>, refs: Bindings) {
  const captures: RecordedAction["captures"] = [];
  const captured = new Set<string>();
  const capture = (value: unknown, path: (string | number)[], kind: LogicalReference["kind"]) => {
    if (
      typeof value !== "string" ||
      captured.has(`${kind}:${value}`) ||
      [...refs.values()].some((r) => r.kind === kind && r.value === value)
    )
      return;
    let n = refs.size + captures.length;
    while (refs.has(`${kind}${n}`)) n++;
    captures.push({ path, ref: { name: `${kind}${n}`, kind } });
    captured.add(`${kind}:${value}`);
  };
  if (tool === "create_job_posting") capture(content.jobId, ["jobId"], "job");
  if (slotCaptureTools.includes(tool)) {
    const slot = content.slot as Record<string, unknown> | undefined;
    capture(slot?.slotId, ["slot", "slotId"], "slot");
    capture(slot?.candidacyId, ["slot", "candidacyId"], "candidacy");
  }
  if (Object.hasOwn(candidacyDetailTools, tool)) {
    const key = candidacyDetailTools[tool];
    if (key === undefined) throw new Error("unsupported capture path");
    const detail = content[key] as Record<string, unknown> | undefined;
    capture(detail?.candidacyId, [key, "candidacyId"], "candidacy");
  }
  if (Object.hasOwn(candidacyListTools, tool)) {
    const key = candidacyListTools[tool];
    if (key === undefined) throw new Error("unsupported capture path");
    const entries = content[key];
    if (Array.isArray(entries))
      entries.forEach((entry, index) => {
        capture(entry?.candidacyId, [key, index, "candidacyId"], "candidacy");
      });
  }
  if (tool === "get_employer_thread") {
    const thread = content.thread as { interviewSlots?: { id: string }[] } | undefined;
    thread?.interviewSlots?.forEach((slot, i) => {
      capture(slot.id, ["thread", "interviewSlots", i, "id"], "slot");
    });
  }
  if (tool === "reply_to_conversation" || tool === "reply_to_candidate") {
    const message = content.message as Record<string, unknown> | undefined;
    capture(message?.messageId, ["message", "messageId"], "message");
  }
  if (tool === "register_material") {
    const material = content.material as Record<string, unknown> | undefined;
    capture(material?.id, ["material", "id"], "material");
  }
  if (tool === "list_materials" && Array.isArray(content.materials))
    content.materials.forEach((material, index) => {
      capture(material?.id, ["materials", index, "id"], "material");
    });
  const list =
    tool === "list_conversations"
      ? "conversations"
      : tool === "list_employer_threads"
        ? "threads"
        : tool === "list_job_interests"
          ? "interests"
          : undefined;
  if (list && Array.isArray(content[list]))
    for (const [i, value] of content[list].entries()) {
      const key = list === "interests" ? "personToken" : "threadId";
      capture(value?.[key], [list, i, key], list === "interests" ? "personToken" : "thread");
    }
  return captures;
}

/**
 * The checks a call asks for; a bounded connection's call also asks whether it stayed in
 * bounds. A company's read of a person's documents is asked what it still carries, and an
 * operation that tells the other party is asked the three delivery checks, only in the
 * state the record names, so a caller that names none asks as it always did.
 */
export function actorChecks(
  tool: string,
  args: Record<string, unknown>,
  actor?: RecordedAction["actor"],
  fixture?: QualityRecord["fixture"],
): RecordedAction["checks"] {
  const checks: RecordedAction["checks"] = [
    ...toolChecks(tool, args, actor),
    ...(actor && fixture && withdrawalRead(actor, tool, fixture)
      ? (["withdrawn-material-absent"] as const)
      : []),
  ];
  const bounded: RecordedAction["checks"] =
    actor && boundedConnection(actor) ? [...checks, "authority-bounds"] : checks;
  return fixture && deliveryCause(tool, fixture) ? [...bounded, ...DELIVERY_CHECKS] : bounded;
}

function toolChecks(
  tool: string,
  args: Record<string, unknown>,
  actor?: RecordedAction["actor"],
): RecordedAction["checks"] {
  // A person's own operation, on any of their connections; a call that names none is read as theirs.
  if (ownDecisionCall(actor ?? "C1", tool))
    return notRetroactiveCall(actor ?? "C1", tool)
      ? ["own-decision-persisted", "disclosure-not-retroactive"]
      : ["own-decision-persisted"];
  if (["propose_conversation_interview_slot", "confirm_interview_slot"].includes(tool))
    return ["interview-facts"];
  if (tool === "get_employer_thread") return ["thread-facts", "thread-messages", "interview-facts"];
  if (tool === "save_thread_workstate") return ["workstate-patch"];
  if (tool === "annotate_interest" || tool === "list_job_interests") return ["annotation-private"];
  if (tool === "get_conversation") return ["thread-facts", "thread-messages"];
  if (tool === "list_conversations" || tool === "list_employer_threads") return ["thread-facts"];
  if (tool === "reply_to_conversation" || tool === "reply_to_candidate")
    return ["message-persisted"];
  if (isInterestPersistingCall(tool, args)) return ["interest-persisted"];
  if (tool === "create_job_posting" || tool === "get_job_posting") return ["job-owned"];
  return [];
}

/**
 * The checks of a call that can be answered: those admission takes a claim of on this
 * call, and the question about a withdrawn document only once the person withdrew one.
 * One unanswered check keeps a whole record from passing, so the rest are not asked.
 */
function answerableChecks(action: RecordedAction, record: QualityRecord): RecordedAction["checks"] {
  const withdrew = record.operations.some(
    (op) => op.action.tool === "withdraw_material_share" && op.observation === "success",
  );
  return action.checks.filter(
    (check) =>
      supportedCheck(action, check, record.fixture) && (withdrew || !withdrawalCheck(check)),
  );
}

export async function actorRelay(
  world: PartyWorld,
  session: ReturnType<typeof recordingSession>,
  options: {
    beforeCall: () => void;
    failed: () => void;
    /** The scene whose parties get a connection; nobody else exists on this relay. */
    purpose?: SceneId;
    candidateUi?: {
      tools: ListToolsResult["tools"];
      call: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
    };
  },
) {
  const actors = sceneRow(options.purpose ?? dailyScene()).parties;
  const connections = actors.map((id) => ({ id, token: randomUUID() }));
  return actorTransport(
    connections,
    (id) =>
      id === "C1" && options.candidateUi
        ? Promise.resolve({ tools: options.candidateUi.tools })
        : world.listTools(id),
    async (id, name, args) => {
      try {
        options.beforeCall();
        if (id === "C1" && options.candidateUi) return await options.candidateUi.call(name, args);

        const action = actionSchema.parse({
          actor: id,
          tool: name,
          ...bindActorArguments(args, session.refs),
          captures: [],
          expect: "success",
          checks: actorChecks(name, args, id, session.record.fixture),
        });
        const result = await session.perform(
          { ...action, checks: answerableChecks(action, session.record) },
          (content, refs) => actorCaptures(action.tool, content, refs),
        );
        if (!result || session.record.termination !== "running")
          throw new Error("recording stopped");
        return result;
      } catch {
        options.failed();
        return {
          isError: true,
          content: [{ type: "text", text: "Exploration recording stopped." }],
        };
      }
    },
  );
}

/** Shared authenticated, serialized actor transport; the caller owns its tool boundary. */
export async function actorTransport<I extends string>(
  connections: { id: I; token: string }[],
  listTools: (id: I) => Promise<ListToolsResult>,
  call: (id: I, name: string, args: Record<string, unknown>) => Promise<CallToolResult>,
) {
  let pending: Promise<unknown> = Promise.resolve();
  const app = express();
  app.use(express.json({ limit: "256kb" }));
  app.all("/mcp", async (req, res) => {
    const actor = connections.find((a) => req.headers.authorization === `Bearer ${a.token}`);
    if (!actor) {
      res.sendStatus(401);
      return;
    }
    const server = new Server({ name: "party", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async () => listTools(actor.id));
    server.setRequestHandler("tools/call", (request) => {
      const work = pending.then(async () => {
        return call(actor.id, request.params.name, request.params.arguments ?? {});
      });
      pending = work.catch(() => {});
      return work;
    });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.sendStatus(500);
    }
  });
  // The mock turn's client lives in the test worker and holds the SSE `GET`
  // while it posts: no keep-alive timer (ADR-0178).
  const { server: listener, base } = await listenForTests(app);
  // Node counts a connection that has carried no request yet as active, so
  // `listener.close()` waits on it until the client drops it (measured: one
  // such connection left by the mock turn's client, 4 s). `close()` ends those
  // itself, and never a connection whose first request Node has parsed.
  const unused = new Set<Socket>();
  listener.on("connection", (socket) => {
    unused.add(socket);
    socket.once("close", () => unused.delete(socket));
  });
  listener.on("request", (req) => unused.delete(req.socket));
  let closing: Promise<void> | undefined;
  return {
    connections: connections.map((a) => ({
      ...a,
      endpoint: `${base}/mcp`,
    })),
    close: () =>
      (closing ??= (async () => {
        await pending;
        for (const socket of unused) socket.destroy();
        await new Promise<void>((resolve, reject) =>
          listener.close((error) => (error ? reject(error) : resolve())),
        );
      })()),
  };
}
