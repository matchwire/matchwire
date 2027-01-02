import { type CredentialRealm, getDb } from "@matchwire/db";
import { getEdition } from "@matchwire/edition";
import { type ApiScope, DEFAULT_LOCALE, type SupportedLocale } from "@matchwire/schema";
import { McpServer } from "@modelcontextprotocol/server";
import { type ResolvedViewer, toolCredentialOf } from "./auth";
import {
  MCP_SERVER_DESCRIPTION,
  MCP_SERVER_ICONS,
  MCP_SERVER_TITLE,
  MCP_SERVER_WEBSITE_URL,
} from "./branding";
import { editionTools } from "./edition-tools";
import { notificationEvents } from "./notification-events";
import { instructionsFor } from "./instructions";
import { boundPersonFields, listedSurface } from "./listed-surface";
import type { CaptureException } from "./internal-failure";
import { registerProductPrompts } from "./prompts";
import type { SeatSurface } from "./seat-surface";
import {
  type AnyToolDefinition,
  registerProductTool,
  requiredScopeForTool,
  type ToolContext,
  toolServesRealm,
} from "./tool";
import { defaultToolsListCaches, memoizeToolsList, type ToolsListSurface } from "./tools-list-memo";
import { productTools } from "./tools";
import { MCP_SERVER_VERSION } from "./version";

/**
 * The matchwire product MCP server (ADR-0073). Every tool in the
 * {@link productTools} registry, and after them every tool a loaded EE module
 * added ({@link editionTools}), is registered through the uniform
 * `registerProductTool` wrapper (outputSchema + structuredContent, stable
 * error mapping, the employer published-job check, and the scope plus
 * persona-binding checks — see `tool.ts`).
 *
 * `resolved` is REQUIRED and PER-CALLER: the identity + permission model
 * resolved from the caller's bearer token (an OAuth access token, or the
 * key the edition's `bearerKeyExtensionSlot` resolves)
 * (`resolveViewerContext`) — by the HTTP host per request, by the stdio
 * entrypoint from `MW_API_KEY` at startup and again before each request.
 * stdio closes the connection if the result changes or the lookup fails.
 * Tools enforce permissions through the shared registration wrapper.
 */
/** The configured public web origin, or undefined (empty/whitespace counts as unconfigured). */
function publicWebUrlOf(options: { publicWebUrl?: string }): string | undefined {
  const value = options.publicWebUrl ?? process.env.MW_PUBLIC_WEB_URL;
  return value === undefined || value.trim() === "" ? undefined : value;
}

/**
 * The tools a credential of `realm` is served, in registration order: the
 * core registry, the same in every edition, then the tools a loaded EE
 * module added (`edition-tools.ts`) — community adds nothing there, so its
 * surface is the core registry and nothing else — each behind the realm
 * gate (ADR-0171): a tool whose declared face does not admit this realm is
 * not in the list, so the name reads as one that never existed. No
 * call-time counterpart — a refusal there would speak different text and
 * give the name away. The bundle is read before anything is composed: it is
 * the last thing that can refuse the composition, and it refuses the whole
 * server or nothing. This is the ONE composition point, shared by the
 * registration loop and the pre-dispatch scope lookup below.
 */
function toolsServing(realm: CredentialRealm): AnyToolDefinition[] {
  const added = editionTools();
  return [...productTools, ...added].filter((tool) => toolServesRealm(tool, realm));
}

/**
 * The scope a `tools/call` naming `name` bills under a credential of
 * `realm`, or `undefined` when no tool of that name is served on that realm
 * (unknown, or the other face's). Read by the HTTP entrance BEFORE an MCP
 * server is built, so a scope-short call can be answered at the
 * HTTP seam as the MCP step-up challenge; the registry's own check inside
 * `registerProductTool` stays unconditional on every entrance (stdio has no
 * HTTP seam, and defence in depth). The same composition the registration
 * loop reads, so the two cannot disagree on which names exist. Never an
 * existence oracle: `undefined` leaves the call to the SDK, whose
 * unknown-tool answer is the realm boundary's posture.
 */
export function requiredScopeForToolName(
  name: string,
  realm: CredentialRealm,
): ApiScope | undefined {
  const tool = toolsServing(realm).find((candidate) => candidate.name === name);
  return tool === undefined ? undefined : requiredScopeForTool(tool);
}

/**
 * How long a client of revision 2026-07-28 may keep what it was shown
 * (ADR-0014). Private: the listing depends on the caller's realm, binding and seat. Five
 * minutes: it changes with a release or a new seat, and a call is checked by
 * itself whatever list the client holds. Older revisions carry no such field.
 */
const LISTING_CACHE = { cacheScope: "private", ttlMs: 300_000 } as const;

function registerProductTools(
  resolved: ResolvedViewer,
  server: McpServer,
  ctx: ToolContext,
  beginActivity?: () => ToolContext["activity"],
) {
  getEdition();
  // One loop over the composition above; `registerProductTool` stays
  // unconditional, so every tool wherever it was defined goes through the
  // same wrapper and the same realm gate.
  for (const tool of toolsServing(resolved.realm))
    registerProductTool(server, tool, ctx, beginActivity);
}

/**
 * The names an evaluator seat is listed: the tools of `realm` that open to it
 * (`evaluatorSeat`, the declaration `seatRefusal` reads at call time), so the
 * listing and the refusal cannot name different sets.
 */
function evaluatorSeatToolNames(realm: CredentialRealm): ReadonlySet<string> {
  return new Set(
    toolsServing(realm)
      .filter((tool) => tool.evaluatorSeat === true)
      .map((tool) => tool.name),
  );
}

export function createMcpServer(
  resolved: ResolvedViewer,
  options: {
    httpEvents?: boolean;
    beginActivity?: () => ToolContext["activity"];
    profileGpc?: boolean;
    locale?: SupportedLocale;
    publicWebUrl?: string;
    /**
     * The process's error tracker (the Sentry SDK's `captureException` fits
     * as it is). A tool call answered `internal` is reported through it once;
     * the stderr line is written with or without it (`internal-failure.ts`).
     */
    captureException?: CaptureException;
    /**
     * The seat this connection is SHOWN by, read by the caller from the
     * roster (`readSeatSurface`): `"evaluator"` swaps the first instructions
     * and narrows `tools/list` to the tools that seat can call. Omitted is
     * `"full"`. It decides nothing about what a call may do — every tool is
     * registered either way and the wrapper asks the roster per call.
     */
    seatSurface?: SeatSurface;
    /**
     * Told once for each answer that shows a client this server: what a host
     * counts as a person's AI being connected. A failed answer tells nothing.
     */
    onConnected?: () => void;
    /** The list handler succeeded, even if it answered from the memo. */
    onToolsListed?: () => void;
  } = {},
): McpServer {
  // The evaluator surface exists for an employer credential bound to a person
  // only: a candidate credential has no seat and a key bound to nobody holds
  // none, whatever the caller passed.
  const bound = resolved.personId !== null;
  const seatSurface: SeatSurface =
    resolved.realm === "employer" && bound && options.seatSurface === "evaluator"
      ? "evaluator"
      : "full";
  // The version is the release-please root version, never a placeholder —
  // read at load time from the version file inside this package. See
  // `version.ts` for why the root package.json is the version source.
  // First-voice instructions ride the SDK's
  // `ServerOptions.instructions` and are persona-split on the credential's
  // REALM (ADR-0170) — a candidate-realm credential gets the job-seeker
  // variant, an employer-realm key the employer variant, and a person in the
  // evaluator seat that seat's own (`instructions.ts`).
  const ctx: ToolContext = {
    // Lazy: constructing a server must not require a configured database
    // (tool calls fail in-band with the stable error mapping instead).
    get db() {
      return getDb();
    },
    viewer: resolved.viewer,
    profileGpc: options.profileGpc,
    credential: toolCredentialOf(resolved),
    locale: options.locale ?? DEFAULT_LOCALE,
    // The web app's public origin (the oauth-discovery env contract) —
    // explicit override first (tests), else the process env; absent means
    // tools hand back app-relative paths.
    ...(publicWebUrlOf(options) === undefined ? {} : { publicWebUrl: publicWebUrlOf(options) }),
    ...(options.captureException === undefined
      ? {}
      : { captureException: options.captureException }),
  };
  const server = new McpServer(
    {
      name: "matchwire",
      version: MCP_SERVER_VERSION,
      title: MCP_SERVER_TITLE,
      description: MCP_SERVER_DESCRIPTION,
      websiteUrl: MCP_SERVER_WEBSITE_URL,
      icons: MCP_SERVER_ICONS,
    },
    {
      ...(options.httpEvents && { extensions: [notificationEvents(ctx)] }),
      instructions: instructionsFor(resolved, seatSurface),
      // No listing changes while a connection lives, so the server promises no
      // notice of a change (ADR-0279). Declared because the SDK promises one
      // for every list that a registration opens.
      capabilities: {
        tools: { listChanged: false },
        ...(resolved.realm === "candidate" ? { prompts: { listChanged: false } } : {}),
      },
      cacheHints: {
        "server/discover": LISTING_CACHE,
        "tools/list": LISTING_CACHE,
        "prompts/list": LISTING_CACHE,
      },
    },
  );
  // The prompt menu is a name the credential's realm decides, like a tool
  // (ADR-0171): the three prompts are written in the job-seeker's first person
  // and name candidate-realm tools, so only a candidate-realm server registers
  // them. An employer-realm server registers none — it declares no `prompts`
  // capability, and `prompts/list` gets the SDK's method-not-found.
  if (resolved.realm === "candidate") registerProductPrompts(server);
  // Edition-aware surface (ADR-0131): the registered tool set is a function
  // of the process's decided edition, so construction requires the boot
  // loader to have completed — the seam's own read hard-errors otherwise
  // (backend server.ts / stdio.ts await loadEdition() at boot; there is no
  // silent community fallback). The explicit read keeps that contract
  // deterministic: a community boot, whose bundle is empty, has still decided.
  registerProductTools(resolved, server, ctx, options.beginActivity);
  // Ahead of the memo below, which answers without what is installed after it.
  if (options.onConnected || options.onToolsListed) {
    tellConnections(server, options.onConnected, options.onToolsListed);
  }
  // The SDK re-converts every tool schema to JSON Schema on each tools/list
  // call, so the result is memoized per PROCESS — but not per process alone.
  // The listing is a function of what this loop registered and of who is
  // shown it: the edition (a process constant fixed at boot), the caller's
  // credential realm (ADR-0170), whether the credential is bound to a person
  // and, on the employer realm, the seat surface. So the memo is keyed by
  // surface; every per-request HTTP server and the resident stdio server share
  // their surface's slot and only that one. Scope and persona stay out of the
  // key — they are enforced per call in `tool.ts`, never in the listing.
  const surface: ToolsListSurface =
    seatSurface === "evaluator"
      ? "employerEvaluator"
      : bound
        ? resolved.realm
        : `${resolved.realm}Unbound`;
  memoizeToolsList(
    server,
    defaultToolsListCaches[surface],
    listedSurface({
      ...(seatSurface === "evaluator" ? { names: evaluatorSeatToolNames(resolved.realm) } : {}),
      // The server fills the person only for a bound credential, so only its
      // listing leaves the field out.
      ...(bound ? { hiddenFields: () => boundPersonFields(toolsServing(resolved.realm)) } : {}),
    }),
  );
  return server;
}

/**
 * Calls `onConnected` after each answer a client starts with: `initialize`, or
 * on revision 2026-07-28 `server/discover` or the tool list, because a client of
 * that revision may ask for the list first. An older client has sent
 * `initialize` before it asks for the list. Only a request of the newer
 * revision carries an envelope.
 */
function tellConnections(
  server: McpServer,
  onConnected?: () => void,
  onToolsListed?: () => void,
): void {
  type Middleware = Parameters<typeof server.server.use>[1];
  const told: Middleware = async (request, ctx, next) => {
    const result = await next(request, ctx);
    onConnected?.();
    return result;
  };
  server.server.use("initialize", told);
  server.server.use("server/discover", told);
  server.server.use("tools/list", (request, ctx, next) =>
    next(request, ctx).then((result) => {
      if (ctx.mcpReq.envelope !== undefined) onConnected?.();
      onToolsListed?.();
      return result;
    }),
  );
}
