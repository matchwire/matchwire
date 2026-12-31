import { isDeepStrictEqual } from "node:util";
import { getDb } from "@matchwire/db";
import {
  apiScopeBundleSlot,
  getExtensionBundle,
  loadEdition,
  notificationKindBundleSlot,
} from "@matchwire/edition";
import { ensureWorkerSchema } from "@matchwire/jobs";
import {
  DEFAULT_LOCALE,
  installApiScopes,
  installNotificationKinds,
  type SupportedLocale,
  supportedLocaleSchema,
} from "@matchwire/schema";
import { isJSONRPCRequest, type Transport } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { type ResolvedViewer, resolveViewerContext } from "./auth";
import { readSeatSurface } from "./seat-surface";
import { createMcpServer } from "./server";

/** stdio has no headers, so its process setting is strict and fail-fast. */
export function resolveStdioLocale(value: string | undefined): SupportedLocale {
  if (value === undefined || value === "") return DEFAULT_LOCALE;
  const parsed = supportedLocaleSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `MW_MCP_LOCALE must be one of ${supportedLocaleSchema.options.join(", ")}; received ${JSON.stringify(value)}`,
    );
  }
  return parsed.data;
}

function apiKeySecret() {
  const secret = process.env.MW_API_KEY;
  if (!secret) {
    throw new Error(
      "MW_API_KEY is not set — the MCP server requires a live credential to act as " +
        "(ADR-0073): an API key issued by the EE edition, or an OAuth access token.",
    );
  }
  return secret;
}

/** The server binds its tools and handlers to the grant it saw at startup. */
function credentialBoundTransport(secret: string, initial: ResolvedViewer): Transport {
  const wire = new StdioServerTransport();
  const transport: Transport = {
    start: () => wire.start(),
    send: (message) => wire.send(message),
    close: () => wire.close(),
  };
  let closed = false;
  wire.onclose = () => {
    closed = true;
    transport.onclose?.();
  };
  wire.onerror = (error) => transport.onerror?.(error);

  // Queue admission only. Notifications and replies keep their place in
  // the stream, and the SDK can still handle them while a tool runs.
  let pending = Promise.resolve();
  wire.onmessage = (message) => {
    pending = pending
      .then(async () => {
        if (closed) return;
        if (isJSONRPCRequest(message)) {
          const current = await resolveViewerContext(getDb(), secret, "both");
          if (closed) return;
          if (!isDeepStrictEqual(current, initial)) return transport.close();
        }
        transport.onmessage?.(message);
      })
      .catch(() => transport.close());
  };
  return transport;
}

/**
 * Run the matchwire MCP server over a stdio transport. stdio has no request
 * headers — the operator launching the process IS the caller — so the
 * credential arrives as `MW_API_KEY` (an API key the EE edition issued, or an
 * OAuth access token) and resolves through the SAME `resolveViewerContext`
 * choke point as HTTP: one identity system, revocation included. Unset or
 * unresolvable ⇒ fail fast BEFORE any transport is touched (deny-by-default)
 * — an unscoped server never starts.
 */
export async function startStdio(): Promise<void> {
  // Edition resolution precedes server construction (ADR-0131):
  // `createMcpServer` reads the process's decided edition and hard-errors on
  // an undecided state. `MW_EE_MODULE` comes from process env like every
  // other setting here; a configured-but-broken module aborts the start —
  // never a silent community fallback. No log line: stdout IS the JSON-RPC
  // wire on this transport. No `host` either: this process initializes no
  // error tracker, so an EE module's reports take the loader's default and go
  // to standard error, which never writes to that wire. The notification
  // kinds and the API scopes the module adds are taken in right after the
  // load, before the server lists a tool or resolves a credential: each
  // vocabulary is fixed from its first read on.
  await loadEdition();
  installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));
  installApiScopes(getExtensionBundle(apiScopeBundleSlot));
  const locale = resolveStdioLocale(process.env.MW_MCP_LOCALE);
  const secret = apiKeySecret();
  // stdio is not an RFC 8707 resource — no URL exists for a token to be
  // bound to — so it takes the REST mirror's both-stores posture:
  // the operator launching the process is the caller, whichever realm's
  // credential they hold.
  const resolved = await resolveViewerContext(getDb(), secret, "both");
  if (resolved === null) {
    throw new Error(
      "MW_API_KEY did not resolve to a live credential — the MCP server " +
        "refuses to start unscoped (ADR-0073).",
    );
  }
  // Database write choke points enqueue via raw SQL
  // `graphile_worker.add_job` in their own transaction — guarantee the
  // queue schema before the first write tool runs. Idempotent.
  await ensureWorkerSchema();
  // The scope, persona-binding and employer published-job checks ride the
  // shared registry, so stdio and HTTP enforce identically.
  // The seat a bound employer credential is shown the server by is read once,
  // here: a resident server has one `initialize`. A seat changed afterwards
  // keeps this listing and these instructions until the process restarts; what
  // a call may do is asked of the roster on every call regardless.
  const seatSurface = await readSeatSurface(getDb(), resolved);
  const build = () => createMcpServer(resolved, { locale, seatSurface });
  // `serveStdio` builds the server at the client's first message, whose revision
  // decides how the connection is served. Built once here as well, so that a
  // server that cannot be built stops the start and not the first message.
  build();
  // No list changes while the process runs, so no subscription is taken.
  serveStdio(build, { transport: credentialBoundTransport(secret, resolved), maxSubscriptions: 0 });
}
