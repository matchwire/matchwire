import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { apiScopeListSchema, apiScopeSchema } from "@matchwire/schema";
import { type CallToolResult, extractWWWAuthenticateParams } from "@modelcontextprotocol/client";
import type { Node, ParseError } from "jsonc-parser";
import { z } from "zod";

/**
 * The sentence the entrance writes beside the envelope. It is prose with no
 * stability promise, so it is held to being there and nothing more, and it
 * never reaches a record. The bound is the inspected body's.
 */
const messageSchema = z
  .string()
  .min(1)
  .max(16 * 1024);
const envelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.literal("forbidden"),
    reason: z.literal("insufficient_scope"),
    details: z.strictObject({ requiredScope: apiScopeSchema }),
  }),
  message: messageSchema,
});
/** The entrance's 401: the same for an unknown, an expired and a revoked credential. */
const unauthenticatedSchema = z.strictObject({
  error: z.strictObject({ code: z.literal("forbidden"), reason: z.literal("unauthenticated") }),
  message: messageSchema,
});
const requestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().finite()]),
  method: z.literal("tools/call"),
  params: z.strictObject({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }),
});
const BODY_LIMIT = 16 * 1024;
const HEADER_LIMIT = 4096;

async function unambiguousJson(text: string) {
  const parsed: unknown = JSON.parse(text);
  const value = envelopeSchema.parse(parsed);
  // JSON.parse validates JSON but discards duplicate names. The JSON grammar
  // tree retains them, including escaped names; load its parser only here.
  const { parseTree } = await import("jsonc-parser");
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
  if (!tree || errors.length) throw new Error("invalid refusal JSON");
  const visit = (node: Node) => {
    if (node.type === "object") {
      const names = new Set<string>();
      for (const property of node.children ?? []) {
        const name = property.children?.[0];
        if (property.type !== "property" || name?.type !== "string")
          throw new Error("invalid refusal JSON property");
        if (names.has(name.value)) throw new Error("ambiguous refusal JSON property");
        names.add(name.value);
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return value;
}

/** Only this response's owning call can consume this in-memory handoff. */
class ObservedScopeRefusal extends Error {
  constructor(
    readonly owner: object,
    readonly observation: CallToolResult,
  ) {
    super("observed scope refusal");
  }
}

/** One response body as text, read to the end within the limit and released whatever happens. */
async function boundedText(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("missing refusal body");
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const bytes = new Uint8Array(BODY_LIMIT);
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.byteLength > bytes.length) throw new Error("refusal body too large");
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function refusal(
  response: Response,
  endpoint: string,
  granted: readonly string[],
  signal: AbortSignal,
) {
  const header = response.headers.get("www-authenticate");
  if (!header || Buffer.byteLength(header) > HEADER_LIMIT) throw new Error("invalid challenge");
  const parsed = extractWWWAuthenticateParams(response);
  const scopes = apiScopeListSchema.parse(parsed.scope?.split(" "));
  const metadata = parsed.resourceMetadataUrl;
  const resource = new URL(endpoint).pathname;
  const metadataPath =
    resource === "/mcp"
      ? "/.well-known/oauth-protected-resource"
      : "/.well-known/oauth-protected-resource/mcp/org";
  if (
    parsed.error !== "insufficient_scope" ||
    (metadata &&
      (!["/mcp", "/mcp/org"].includes(resource) ||
        metadata.href !== new URL(metadataPath, endpoint).href))
  )
    throw new Error("invalid challenge");
  // The reader accepts the entrance's canonical form only: no duplicated,
  // ignored or ambiguous auth parameters survive the SDK parser's projection.
  const canonical =
    `Bearer error="insufficient_scope", scope="${scopes.join(" ")}"` +
    (metadata ? `, resource_metadata="${metadata.href}"` : "");
  if (header !== canonical) throw new Error("invalid challenge");
  if (response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw new Error("invalid refusal media type");
  const value = await unambiguousJson(await boundedText(response, signal));
  const required = value.error.details.requiredScope;
  apiScopeListSchema.parse(granted);
  if (
    granted.includes("*") ||
    granted.includes(required) ||
    !isDeepStrictEqual(scopes, [...granted, required])
  )
    throw new Error("contradictory scope refusal");
  // The envelope alone is handed on, without the sentence the entrance writes
  // beside it: a stored observation holds no prose.
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: value.error }) }],
  } satisfies CallToolResult;
}

/** The reason a revoked connection's refusal carries in a record's memory; not a product slug. */
export const REVOKED_CONNECTION = "connection_revoked";

/**
 * The service answers an unknown, expired and revoked credential alike, so the answer
 * alone proves nothing: it is a refusal only when it is the entrance's exact 401 and the
 * owner's own SQL reads this connection's credential as revoked.
 */
async function revokedRefusal(
  response: Response,
  endpoint: string,
  revoked: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<{ observation: CallToolResult } | { response: Response }> {
  // The body is read here, so an answer that is not this refusal is handed on rebuilt.
  let text = "";
  const unread = () => ({
    response: new Response(text, { status: response.status, headers: response.headers }),
  });
  if (
    response.redirected ||
    response.url !== endpoint ||
    response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json"
  )
    return { response };
  let body: unknown;
  try {
    text = await boundedText(response, signal);
    body = JSON.parse(text);
  } catch {
    return unread();
  }
  if (!unauthenticatedSchema.safeParse(body).success || !(await revoked())) return unread();
  return {
    observation: {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ error: { code: "forbidden", reason: REVOKED_CONNECTION } }),
        },
      ],
    },
  };
}

/** SDK fetch seam, opt-in for one recorded operation; default calls stay untouched. */
export function scopeRefusalObserver(connection: {
  endpoint: string;
  authorization: string;
  scopes: readonly string[];
  /** Whether the owner's SQL reads this connection's credential as revoked. */
  revoked?: () => Promise<boolean>;
}) {
  type Call = {
    name: string;
    args: Record<string, unknown>;
    controller: AbortController;
    started: boolean;
    active: boolean;
    pending?: Promise<Response>;
  };
  const calls = new AsyncLocalStorage<Call>();
  const fetch: typeof globalThis.fetch = (input, init) => {
    const call = calls.getStore();
    if (!call) return globalThis.fetch(input, init);
    if (call.pending || !call.active)
      return Promise.reject(new Error("duplicate observation request"));
    const work = async () => {
      const request = requestSchema.parse(JSON.parse(String(init?.body)));
      if (
        !call.active ||
        call.started ||
        String(input) !== connection.endpoint ||
        init?.method !== "POST" ||
        new Headers(init.headers).get("authorization") !== connection.authorization ||
        request.params.name !== call.name ||
        !isDeepStrictEqual(request.params.arguments, call.args)
      )
        throw new Error("unbound observation request");
      call.started = true;
      const response = await globalThis.fetch(input, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([call.controller.signal, ...(init.signal ? [init.signal] : [])]),
      });
      if (!call.active || call.controller.signal.aborted) {
        await response.body?.cancel();
        throw new Error("expired observation response");
      }
      if (response.status === 401 && connection.revoked) {
        const read = await revokedRefusal(
          response,
          connection.endpoint,
          connection.revoked,
          call.controller.signal,
        );
        if ("response" in read) return read.response;
        if (!call.active || call.controller.signal.aborted)
          throw new Error("expired observation response");
        throw new ObservedScopeRefusal(call, read.observation);
      }
      if (response.status !== 403) return response;
      try {
        if (response.redirected || response.url !== connection.endpoint)
          throw new Error("unbound observation response");
        const observation = await refusal(
          response,
          connection.endpoint,
          connection.scopes,
          call.controller.signal,
        );
        if (!call.active || call.controller.signal.aborted)
          throw new Error("expired observation response");
        throw new ObservedScopeRefusal(call, observation);
      } finally {
        if (!response.body?.locked) await response.body?.cancel().catch(() => {});
      }
    };
    const pending = work();
    call.pending = pending;
    return pending;
  };
  return {
    fetch,
    async observe(
      name: string,
      args: Record<string, unknown>,
      action: () => Promise<CallToolResult>,
      signal: AbortSignal,
    ): Promise<CallToolResult> {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      const call: Call = {
        name,
        args: structuredClone(args),
        controller,
        started: false,
        active: true,
      };
      try {
        return await calls.run(call, action);
      } catch (error) {
        if (error instanceof ObservedScopeRefusal && error.owner === call && !signal.aborted)
          return error.observation;
        throw error;
      } finally {
        call.active = false;
        controller.abort();
        await call.pending?.catch(() => {});
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
