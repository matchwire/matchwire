import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createGzip } from "node:zlib";
import { createRateLimitFailOpenRecorder, type RateLimitGate } from "@matchwire/cache";
import { clientAddressRule } from "@matchwire/cache/client-address";
import { errorLogLines, getDb } from "@matchwire/db";
import { beginMcpOperation, getEdition } from "@matchwire/edition";
import { SMS_STATUS_CALLBACK_PATH } from "@matchwire/sms";
import {
  createMcpServer,
  editionTools,
  type OAuthStoreSelection,
  type ResolvedViewer,
  recordMcpInternalFailure,
  requiredScopeForToolName,
  seatSurfaceForRequest,
  seatRefusal,
  toolCredentialOf,
  type HostRefusal,
  type ToolErrorPayload,
} from "@matchwire/mcp";
import {
  type ApiScope,
  IMPORT_FILE_NAME_MAX_BYTES,
  IMPORT_FILE_BASE64_MAX_LENGTH,
  DEFAULT_LOCALE,
  hasApiScope,
  matchAcceptLanguage,
} from "@matchwire/schema";
import { toWebRequest } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import * as Sentry from "@sentry/node";
import express, {
  type ErrorRequestHandler,
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { z } from "zod";
import {
  type McpEntranceChallenges,
  type McpProtectedResource,
  mcpChallenges,
  mcpProtectedResource,
  orgMcpChallenges,
  orgMcpProtectedResource,
  stepUpScope,
  wwwAuthenticateChallenge,
} from "./oauth-discovery";
import { type BearerGuard, createBearerGuard } from "./bearer-guard";
import { markEntranceResponse, refuseAsHost } from "./host-refusal";
import {
  MATERIAL_REQUEST_BYTES,
  MATERIAL_ENVELOPE_BYTES,
  MCP_JSON_BODY_LIMIT_BYTES,
  REST_JSON_BODY_LIMIT_BYTES,
} from "./body-limits";
import { deployedCommit } from "./deployed-commit";
import { type EditionRoute, editionRoutes, formatEditionRoutesLog } from "./edition-routes";
import { createApiRateLimiter } from "./ratelimit";
import { createResendWebhookHandler, MAX_RESEND_EVENT_BYTES } from "./resend-webhook";
import {
  createTwilioSmsStatusWebhookHandler,
  MAX_TWILIO_STATUS_EVENT_BYTES,
} from "./twilio-sms-status-webhook";

// No A2A surface: no /a2a route exists and none is planned, and publishing a
// discovery card without its route is forbidden (ADR-0052).

/** The method an MCP entrance takes: the `Allow` header's value, and the detail of its 405. */
const ENTRANCE_METHOD = "POST";

// The guard can check a grant before reading a body, but only a parsed
// request can prove which tool it calls. Reject batches and other arguments
// before building a server. The SDK still checks the scope and subject.
const materialCall = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string().max(MATERIAL_ENVELOPE_BYTES)]),
  method: z.literal("tools/call"),
  params: z.strictObject({
    name: z.literal("register_material"),
    _meta: z.unknown().optional(),
    arguments: z.strictObject({
      personId: z.uuid().optional(),
      file: z.strictObject({
        name: z.string().max(IMPORT_FILE_NAME_MAX_BYTES),
        base64: z.string().max(IMPORT_FILE_BASE64_MAX_LENGTH),
      }),
    }),
  }),
});
const readMaterial = express.raw({
  type: "application/json",
  inflate: false,
  limit: MATERIAL_REQUEST_BYTES,
});
// One slot for the process, not one per app, because the limit protects the
// memory of the process. Every app in it shares that memory.
let receivingMaterial = false;

function largeMaterialBody(
  callers: WeakMap<Request, ResolvedViewer>,
  handle: RequestHandler,
): RequestHandler {
  return async function readLargeMaterial(req, res, next) {
    const length = Number(req.get("Content-Length"));
    if (!(length > MCP_JSON_BODY_LIMIT_BYTES)) return next();
    const caller = callers.get(req);
    const reject = () =>
      refuseAsHost(req, res, 413, { code: "refused", reason: "payload_too_large" });
    if (
      length > MATERIAL_REQUEST_BYTES ||
      caller?.realm !== "candidate" ||
      !caller.personId ||
      !hasApiScope(caller.scopes, "material:write") ||
      (req.get("Content-Encoding") ?? "identity").toLowerCase() !== "identity" ||
      !/^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(req.get("Content-Type") ?? "")
    )
      return reject();
    if (receivingMaterial) {
      res.set("Retry-After", "1");
      refuseAsHost(req, res, 429, {
        code: "unavailable",
        reason: "rate_limited",
        details: { retryAfterSeconds: 1 },
      });
      return;
    }
    receivingMaterial = true;
    try {
      const timeout = setTimeout(() => req.destroy(), 30_000);
      try {
        await new Promise<void>((resolve, fail) =>
          readMaterial(req, res, (err) => (err ? fail(err) : resolve())),
        );
      } catch {
        if (!res.destroyed) reject();
        return;
      } finally {
        clearTimeout(timeout);
      }
      const raw: unknown = req.body;
      if (!Buffer.isBuffer(raw)) return reject();
      if (raw.byteLength !== length) return reject();
      try {
        req.body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      } catch {
        refuseAsHost(req, res, 400, { code: "refused", reason: "malformed_json" });
        return;
      }
      const call = materialCall.safeParse(req.body);
      if (
        !call.success ||
        length - call.data.params.arguments.file.base64.length > MATERIAL_ENVELOPE_BYTES
      )
        return reject();
      await handle(req, res, next);
    } finally {
      receivingMaterial = false;
    }
  };
}

const singleList = z.object({
  method: z.literal("tools/list"),
  id: z.union([z.string().max(MCP_JSON_BODY_LIMIT_BYTES), z.number()]),
});

/**
 * Write the SDK's answer to an MCP request. A client that leaves early is no
 * failure; an answer that breaks off by itself is thrown.
 */
async function sendMcpAnswer(
  answer: globalThis.Response,
  res: Response,
  signal: AbortSignal,
  listing?: { succeeded: boolean },
): Promise<void> {
  res.status(answer.status).setHeaders(answer.headers);
  if (answer.body === null) {
    res.end();
    return;
  }
  try {
    const body = Readable.fromWeb(answer.body as WebReadableStream, { signal });
    if (listing && answer.status === 200 && !res.hasHeader("Content-Encoding")) {
      // Older clients get a stream before the handler settles. Wait for its
      // first bytes without consuming them. A JSON-RPC error can also be HTTP 200.
      await once(body, "readable");
      if (listing.succeeded && body.readableLength > 0) {
        res.vary("Accept-Encoding");
        if (res.req.acceptsEncodings("gzip", "identity") === "gzip") {
          res.set("Content-Encoding", "gzip");
          res.removeHeader("Content-Length");
          await pipeline(body, createGzip(), res);
          return;
        }
      }
    }
    await pipeline(body, res);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ERR_STREAM_PREMATURE_CLOSE" && !(signal.aborted && code === "ABORT_ERR"))
      throw error;
  }
}

/**
 * The 403 of a live credential that lacks a scope (ADR-0105): 401 =
 * authentication (`./bearer-guard.ts`), 403 = authorization. The header is the
 * MCP step-up challenge — `WWW-Authenticate: Bearer
 * error="insufficient_scope", scope="<granted ∪ missing>"`, plus the
 * entrance's `resource_metadata` pointer under the 401's condition — through
 * which a client re-authorizes with the widened scope (the person decides on
 * the consent screen; nothing here widens a grant). The body is the MCP
 * `forbidden` envelope (`toolErrorEnvelopeOf`) so agents branch on the
 * same vocabulary on both surfaces, and on an entrance the sentence that
 * names the missing scope beside it; `details` carries only the static
 * required-scope string (several, space-separated, when one batch was short
 * of several). A lane-B Bearer key (ADR-0175) that is short of a scope gets
 * the same header: a key is widened by re-minting, not on a consent screen,
 * so for it the hint is inert and the envelope is the whole answer — the
 * credential kinds are not told apart at this seam.
 */
function refuseScope(
  resolved: ResolvedViewer,
  missing: readonly ApiScope[],
  req: Request,
  res: Response,
  challenges: McpEntranceChallenges,
): void {
  res.set("WWW-Authenticate", challenges.insufficientScope(stepUpScope(resolved.scopes, missing)));
  refuseAsHost(req, res, 403, {
    code: "forbidden",
    reason: "insufficient_scope",
    details: { requiredScope: missing.join(" ") },
  });
}

/**
 * The answer to a caller the seat check stopped on a bundle's bearer route
 * (ADR-0105): `403` with the MCP `forbidden` envelope — `subject_not_member`
 * or `seat_restricted` — and no step-up header, because no wider grant
 * clears it. A check that could not be made is the entrance's `503`, the
 * answer the guard gives when the credential could not be resolved.
 */
function refuseSeat(refusal: ToolErrorPayload, req: Request, res: Response): void {
  if (refusal.code === "forbidden") res.status(403).json({ error: refusal });
  else refuseAsHost(req, res, 503, { code: "unavailable", reason: "auth_unavailable" });
}

/** Scope enforcement on a bundle's bearer route: true to proceed, else answered with {@link refuseScope}. */
function requireScope(
  resolved: ResolvedViewer,
  required: ApiScope,
  req: Request,
  res: Response,
  challenges: McpEntranceChallenges,
): boolean {
  if (hasApiScope(resolved.scopes, required)) return true;
  refuseScope(resolved, [required], req, res, challenges);
  return false;
}

/**
 * The scopes a tool or notification read needs that the credential does not hold —
 * the pre-dispatch half of the MCP step-up seam. The
 * specification places the scope challenge at the HTTP request level and
 * the SDK's client transport answers it there, so the only place matchwire
 * can emit it is before the server transport takes the response. Reads
 * `method` and `params.name` of each JSON-RPC request object in the body (a
 * single request, or every member of a batch) and nothing else — never the
 * arguments — and consults the same composition `createMcpServer` registers
 * from (`requiredScopeForToolName`) with the same check the registry makes
 * at call time (`hasApiScope`): the registry's check is not re-implemented,
 * it is called earlier, and it still runs inside the server afterwards
 * (stdio, and defence in depth). A name the realm does not serve — unknown,
 * or the other face's — is left to the SDK, whose unknown-tool answer is the
 * existence posture of ADR-0171: a scope gate in front of it must not become
 * an oracle. Both event methods need the same scope as the notification feed.
 */
function missingMcpScopes(
  body: unknown,
  resolved: ResolvedViewer,
  httpEvents: boolean,
): ApiScope[] {
  const missing: ApiScope[] = [];
  for (const message of Array.isArray(body) ? body : [body]) {
    const call = (httpEvents ? scopedRequest : toolCallRequestSchema).safeParse(message);
    if (!call.success) continue;
    const required =
      call.data.method === "tools/call"
        ? requiredScopeForToolName(call.data.params.name, resolved.realm)
        : "notification:read";
    if (required === undefined || hasApiScope(resolved.scopes, required)) continue;
    if (!missing.includes(required)) missing.push(required);
  }
  return missing;
}

/**
 * The tool call shape the gate reads off the untrusted body (Zod at the edge,
 * ADR-0045): a JSON-RPC `tools/call` REQUEST — id-bearing, so a notification
 * is not one — with a string `params.name`. Permissive everywhere else: the
 * arguments and any other member stay unread, and a body that does not
 * match passes through to the SDK, whose own JSON-RPC parse answers it.
 */
// unbounded-string: read-only comparison against the registry's tool names
// inside a body already capped by MCP_JSON_BODY_LIMIT_BYTES; nothing here is
// stored or echoed.
const toolCallRequestSchema = z
  .object({
    id: z.union([z.string(), z.number()]),
    method: z.literal("tools/call"),
    params: z.object({ name: z.string() }).passthrough(),
  })
  .passthrough();
const scopedRequest = z.union([
  toolCallRequestSchema,
  z.object({
    id: z.union([z.string().max(MCP_JSON_BODY_LIMIT_BYTES), z.number()]),
    method: z.enum(["events/list", "events/poll"]),
  }),
]);

/**
 * Only known body-parser errors may set the response status. Trusting an arbitrary
 * error's status would let unrelated code choose the response. Unsupported charset and
 * encoding share one 415 reason. Keep `payload_too_large` distinct from `paste_too_long`
 * because transport limits count bytes while the application counts characters.
 */
const BODY_PARSER_FAILURES: Readonly<Record<string, { status: number; payload: HostRefusal }>> = {
  "entity.too.large": { status: 413, payload: { code: "refused", reason: "payload_too_large" } },
  "entity.parse.failed": { status: 400, payload: { code: "refused", reason: "malformed_json" } },
  "charset.unsupported": {
    status: 415,
    payload: { code: "refused", reason: "unsupported_media_type" },
  },
  "encoding.unsupported": {
    status: 415,
    payload: { code: "refused", reason: "unsupported_media_type" },
  },
};

/**
 * A body that names `gzip` or `deflate` but does not inflate — empty,
 * not compressed at all, cut short — fails inside zlib, and body-parser
 * hands on zlib's own error with no `type`, marked `status: 400` on the way.
 * Both are read: the code says the data was bad, the 400 says the parser
 * passed it on, so a zlib error a route lets escape still answers 500. Only
 * the codes that describe the DATA are listed: `Z_MEM_ERROR` and
 * `Z_STREAM_ERROR` are the server's own failures and stay 500. The status is
 * read, never reflected. `malformed_body`, not `malformed_json`: the raw
 * webhook seats read bodies that are not JSON, and what the sender has to
 * fix is the compression.
 */
const MALFORMED_BODY_FAILURE = {
  status: 400,
  payload: { code: "refused", reason: "malformed_body" },
} as const satisfies { status: number; payload: HostRefusal };
const ZLIB_DATA_ERROR_CODES: ReadonlySet<string> = new Set([
  "Z_DATA_ERROR",
  "Z_BUF_ERROR",
  "Z_NEED_DICT",
]);

function bodyParserFailureOf(err: unknown): { status: number; payload: HostRefusal } | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { type, code, status } = err as { type?: unknown; code?: unknown; status?: unknown };
  if (typeof type === "string") return BODY_PARSER_FAILURES[type];
  if (status === 400 && typeof code === "string" && ZLIB_DATA_ERROR_CODES.has(code)) {
    return MALFORMED_BODY_FAILURE;
  }
  return undefined;
}

/**
 * The terminal error handler: body-parser failures — and anything
 * else that falls through the routes — answer the host's envelope
 * (`./host-refusal.ts`: the envelope a tool's refusal carries, and on an MCP
 * entrance its sentence) instead of express's default `text/html` page (which, with
 * `NODE_ENV` unset, carries an absolute-path stack trace in the body).
 * Registered LAST in `createApp` (express error middleware runs in
 * registration order); exported so unit tests can drive it directly.
 * Unknown errors disclose nothing — no message, no stack, no path — and
 * take 500 from the fixed map's fallback, never from `err.status`. A
 * half-written response is express's to finish: `headersSent` delegates to
 * `next(err)` rather than stacking JSON onto partial output.
 */
export const bodyParserErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const known = bodyParserFailureOf(err);
  if (known === undefined) {
    refuseAsHost(req, res, 500, { code: "internal" });
    return;
  }
  refuseAsHost(req, res, known.status, known.payload);
};

/**
 * Every path a core route answers, in mount order. A route an EE module adds
 * may take none of them, nor a path under one (./edition-routes.ts). Kept by
 * hand beside the mounts below; `app-edition-routes.test.ts` walks the real
 * router and fails when the two disagree.
 */
export const CORE_ROUTE_PATHS: readonly string[] = [
  "/webhooks/resend",
  SMS_STATUS_CALLBACK_PATH,
  "/health",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp/org",
  "/mcp",
  "/mcp/org",
];

export interface CreateAppOptions {
  /**
   * Rate limiter seam: defaults to
   * `createApiRateLimiter()` — Upstash when configured, else in-process.
   */
  rateLimiter?: RateLimitGate;
}

function mountProtectedResourceMetadata(app: Express) {
  const serveProtectedResource =
    (prmOf: () => McpProtectedResource | null): RequestHandler =>
    (_req, res) => {
      const prm = prmOf();
      if (prm === null) {
        res.status(404).json({ error: "not found" });
        return;
      }
      // nosemgrep: rules_lgpl_javascript_headers_rule-express-cors -- public OAuth resource metadata, read by any client (2026-12-14)
      res.set("Access-Control-Allow-Origin", "*").json(prm.metadata);
    };
  app.get("/.well-known/oauth-protected-resource", serveProtectedResource(mcpProtectedResource));
  app.get(
    "/.well-known/oauth-protected-resource/mcp/org",
    serveProtectedResource(orgMcpProtectedResource),
  );
}

/**
 * Hand what an EE module's route threw to `next`, which is Sentry's capture
 * and then the terminal envelope.
 *
 * What was thrown goes on as the `cause` of a new error, never as itself.
 * Each reader down the chain takes its cue from the value it is handed:
 * `next` reads a falsy value as "no error" and the strings `"route"` and
 * `"router"` as routing signals, Sentry's handler skips an error that carries
 * a status below 500, and the terminal handler picks its answer by a `type`
 * field or a zlib `code`. The new error carries none of those, so the failure
 * is reported and answered `500` whatever the thrown value carries. Its
 * message names the route.
 */
function passFailureTo(route: EditionRoute, next: NextFunction): (thrown: unknown) => void {
  return (thrown) => {
    next(
      new Error(`A route the EE module added failed: ${route.method} ${route.path}`, {
        cause: thrown,
      }),
    );
  };
}

/**
 * Whether the request declares a body that the route's JSON parser will not
 * read. That parser reads a body only under `application/json` and leaves
 * `req.body` as `{}` for any other request, so a handler cannot tell a body
 * sent under another type, or under none, from an empty object.
 *
 * A body is declared by a `Transfer-Encoding` header or a `Content-Length`
 * above zero; nothing of it is read to decide. `Content-Length: 0` is no
 * body: it is what a client sends on a `POST` without one. The type is asked
 * of `req.is`, the function the parser itself asks, so the two never
 * disagree about case or parameters.
 */
function declaresUnreadBody(req: Request): boolean {
  const declared =
    req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"]) > 0;
  return declared && !req.is("application/json");
}

/**
 * Mount one route an EE module added, behind what its declarations ask for,
 * in this order:
 *
 * - `access.kind: "bearer"` — the core's own guard, in the order the core's
 *   bearer routes take it (`./bearer-guard.ts`): the guard reads the address's
 *   and credential's budgets, resolves the credential and counts the request, then
 *   `requireScope`, then the seat check an MCP tool call takes
 *   (`seatRefusal`). Each answers for the caller it stops, so the handler
 *   runs only for a credential that holds the scope and, when it is bound to
 *   a staff member, whose person is on the roster in a full seat today — no
 *   bundle route opens to the evaluator seat. The caller the handler receives
 *   is the one the guard resolved for this very request. A `public` route
 *   gets none of these.
 * - the body. A route that declares `rawBody` gets a raw parser at the
 *   declared limit. Any other route first refuses the request whose body the
 *   JSON parser would pass over (`declaresUnreadBody`, which reads headers
 *   only) and then gets a JSON parser at `REST_JSON_BODY_LIMIT_BYTES`. Either
 *   parser stands behind the guard, so on a `bearer` route no body is read
 *   for a caller whom the guard stops, and a malformed or oversize body is
 *   answered only after the request was counted. A `public` route has no
 *   guard, so its body is read for any caller.
 * - the handler. Express 4 does not observe the promise an async handler
 *   returns, so a rejection would leave the request unanswered and
 *   unreported; a throw and a rejection alike go to `next`, and so does a
 *   failure of the guard itself.
 */
function mountEditionRoute(app: Express, route: EditionRoute, guard: BearerGuard): void {
  const { access, rawBody, handler } = route;
  // The route as the bundle declared it — a shape, never a request's path.
  const shape = `${route.method.toUpperCase()} ${route.path}`;
  // Who each request resolved to, handed from the guard to the handler. Keyed
  // by the request object and private to this route: nothing a request
  // carries can stand in for it.
  const callers = new WeakMap<Request, ResolvedViewer>();
  const handlers: RequestHandler[] = [];
  if (access.kind === "bearer") {
    handlers.push((req, res, next) => {
      guard
        .admit(req, res, {
          oauthStores: access.oauthStores,
          route: shape,
          challenge: wwwAuthenticateChallenge,
        })
        .then((resolved) => {
          if (resolved === undefined) return;
          // `editionRoutes()` held the scope against `apiScopes()` when the
          // bundle was read, so what reaches `requireScope` is one the process
          // grants; the cast only names what that check established
          // (`HttpRouteAccess.scope` is a string on the seam's side).
          const scope = access.scope as ApiScope;
          if (!requireScope(resolved, scope, req, res, mcpChallenges())) return;
          return seatRefusal(
            {
              db: getDb(),
              viewer: resolved.viewer,
              credential: toolCredentialOf(resolved),
              captureException: Sentry.captureException,
            },
            false,
            scope,
            { route: shape },
          ).then((refusal) => {
            if (refusal !== null) {
              refuseSeat(refusal, req, res);
              return;
            }
            callers.set(req, resolved);
            next();
          });
        })
        .catch(passFailureTo(route, next));
    });
  }
  if (rawBody !== undefined) {
    handlers.push(express.raw({ type: () => true, limit: rawBody.limit }));
  } else {
    handlers.push(function refuseUnreadBody(req, res, next) {
      if (declaresUnreadBody(req)) {
        refuseAsHost(req, res, 415, { code: "refused", reason: "unsupported_media_type" });
        return;
      }
      next();
    });
    handlers.push(express.json({ limit: REST_JSON_BODY_LIMIT_BYTES }));
  }
  handlers.push((req, res, next) => {
    const caller = callers.get(req);
    if (access.kind === "bearer" && caller === undefined) {
      // Not reachable while the guard above is mounted in front; if it ever
      // is, the request fails closed instead of running without a caller.
      next(
        new Error(
          `A bearer route the EE module added was reached without a resolved caller: ${route.method} ${route.path}`,
        ),
      );
      return;
    }
    new Promise<void>((resolve) => {
      resolve(handler(req, res, caller));
    }).catch(passFailureTo(route, next));
  });
  app[route.method](route.path, ...handlers);
}

/**
 * The matchwire agent-core HTTP app (ADR-0052): `/health`, the OAuth
 * discovery documents and the product MCP server over Streamable HTTP
 * (`/mcp`, `/mcp/org`), plus the seat of the EE module's HTTP route bundle.
 * Exported (not served) so it is testable. The REST surface and its OpenAPI
 * document are the EE module's, served from that bundle; the core mounts no
 * REST route of its own.
 *
 * `/health` is public; `/mcp` and `/mcp/org`, and a bundle route declared
 * `bearer`, require a bearer API credential (ADR-0073) resolved per
 * request — never per process — behind the bearer guard, which reads the
 * address and credential budgets before resolution and counts the request
 * after it (`./bearer-guard.ts`).
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  // Which address a request is counted under (docs/decisions/0280). Read here,
  // so a MW_TRUST_PROXY nobody can read stops the process before `listen`.
  // Express's own `trust proxy` stays off: nothing here reads what it controls.
  const addressRule = clientAddressRule();

  // The routes the loaded EE module adds, read and checked before anything is
  // mounted: a bundle that fails a check throws here, so the process stops
  // before `listen`. Community reads as no routes.
  const bundleRoutes = editionRoutes(CORE_ROUTE_PATHS);

  const limiter = options.rateLimiter ?? createApiRateLimiter();
  // The fold and the tracker are read when a record is written, as at the
  // other capture sites.
  const failOpen = createRateLimitFailOpenRecorder(
    (error) => errorLogLines(error),
    (error, context) => Sentry.captureException(error, context),
  );

  // One guard for every bearer route: both entrances and the bearer routes an
  // EE module adds share the same address and credential budgets.
  // `/health` stays unlimited (public, cheap).
  const guard = createBearerGuard({ limiter, failOpen, addressRule });

  // Resend event webhook (ADR-0124): mounted with its own raw-body parser,
  // the only reader of its body, because Svix signature verification needs
  // the exact request bytes — a JSON parse/re-stringify round trip breaks
  // the HMAC. Authentication is the signature itself (no
  // bearer credential, no rate limiter: verification is one cheap constant-
  // time HMAC with no DB lookup, and Svix retries would amplify a limiter's
  // false 429s). Dark (404) until MW_RESEND_WEBHOOK_SECRET is supplied.
  app.post(
    "/webhooks/resend",
    express.raw({ type: () => true, limit: MAX_RESEND_EVENT_BYTES }),
    createResendWebhookHandler(),
  );

  // Twilio delivery-status callback: a raw parser of its own as well
  // — the body is a form, not JSON, and the receiver reads it itself. Dark
  // (404) until MW_SMS_STATUS_CALLBACK_SECRET is supplied; authenticated by
  // that secret as HTTP Basic, compared in constant time with no DB lookup.
  app.post(
    SMS_STATUS_CALLBACK_PATH,
    express.raw({ type: () => true, limit: MAX_TWILIO_STATUS_EVENT_BYTES }),
    createTwilioSmsStatusWebhookHandler(),
  );

  // Read once: the identity is the process's, never the request's.
  const commit = deployedCommit(process.env);
  app.get("/health", (_req, res) => {
    res.set({ "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" });
    res.json({ status: "ok", commit, edition: getEdition() });
  });

  // Browser clients fetch metadata across origins without credentials. Keep discovery
  // public for each resource, but return 404 until both origins are configured.
  mountProtectedResourceMetadata(app);

  // MCP over Streamable HTTP (ADR-0014/0052), in revision 2026-07-28 and in the
  // older ones: the SDK's handler reads from each request which one it speaks.
  // Stateless — a fresh server and handler per request — so the service scales
  // horizontally with no shared session state. ONE handler composition for both
  // resources: `/mcp` is the candidate resource, `/mcp/org` the staff one. The entrance
  // decides only WHICH OAuth store may resolve the secret and which PRM the
  // 401 challenge points at; the tool surface is still chosen by the
  // CREDENTIAL's realm inside `createMcpServer` (ADR-0171) — an entrance
  // never selects tools, so Bearer keys behave identically at both.
  // An EE module's tool bundle is read once here, for its checks alone: a
  // bundle `createMcpServer` would refuse throws out of `createApp`, so the
  // process stops before `listen`. Left to the per-request composition below,
  // the same refusal would answer every MCP request with the `internal`
  // envelope while the process stays up. Community and a well-formed bundle
  // pass through.
  editionTools();
  // The entrances take POST and nothing else. A GET would ask for the stream a
  // server sends its own messages on; a server built for one request and gone
  // with it has nobody to send any, so the stream would stay open and silent
  // until the client let go. A DELETE would end a session, and there is none.
  // Every other method gets the answer the MCP transport names for a server
  // that offers no such stream.
  // Who may ask is decided first, as for every other request.
  //
  // Each entrance runs these steps in order: the guard and the method
  // check, which read nothing of the body; the JSON parser; the MCP server.
  // So no request without a valid credential has its body read, and a
  // malformed or oversize body is answered only after admission.
  // Who each request resolved to is handed from the first handler to the
  // last, keyed by the request object: nothing a request carries can stand in
  // for it.
  const callers = new WeakMap<Request, ResolvedViewer>();
  const admitToEntrance =
    (
      route: string,
      oauthStores: OAuthStoreSelection,
      challenges: McpEntranceChallenges,
    ): RequestHandler =>
    (req, res, next) => {
      // First, so every refusal this request gets, the terminal handler's
      // included, carries the entrance's sentence.
      markEntranceResponse(res);
      guard
        .admit(req, res, {
          oauthStores,
          route,
          challenge: challenges.unauthorized,
          judgesOrigin: true,
        })
        .then((resolved) => {
          if (resolved === undefined) return;
          if (req.method !== ENTRANCE_METHOD) {
            res.set("Allow", ENTRANCE_METHOD);
            refuseAsHost(req, res, 405, {
              code: "refused",
              reason: "method_not_allowed",
              details: { allow: ENTRANCE_METHOD },
            });
            return;
          }
          callers.set(req, resolved);
          next();
        })
        .catch(next);
    };
  // Enough bytes for a full multibyte paste: otherwise CJK input can hit a
  // transport error before the application checks its character limit.
  const entranceBody = express.json({ limit: MCP_JSON_BODY_LIMIT_BYTES });
  const mcpHandler =
    (route: string, challenges: McpEntranceChallenges): RequestHandler =>
    async (req, res, next) => {
      const resolved = callers.get(req);
      if (resolved === undefined) {
        // Not reachable while the guard is mounted in front; if it ever is,
        // the request fails closed instead of running without a caller.
        next(new Error(`An MCP entrance was reached without a resolved caller: ${route}`));
        return;
      }
      // Then the one surface-level scope answer: a tool or event request the
      // credential's grant does not reach is the HTTP step-up challenge, sent
      // while this handler still owns the response. Everything else — the
      // persona-binding and employer published-job checks, and the scope
      // check itself once more — rides the shared registry per tool
      // (`tool.ts`), in-band.
      const httpEvents = req.get("mcp-protocol-version") === "2026-07-28";
      const missing = missingMcpScopes(req.body, resolved, httpEvents);
      if (missing.length > 0) {
        refuseScope(resolved, missing, req, res, challenges);
        return;
      }
      try {
        // `getDb` stays lazy inside the registry (tool calls fail in-band,
        // never at server construction).
        const principal = resolved.mcpPrincipal;
        const gpc = req.get("sec-gpc") === "1";
        const beginActivity = principal ? () => beginMcpOperation(principal, gpc) : undefined;
        const listing = singleList.safeParse(req.body).success ? { succeeded: false } : undefined;
        const server = createMcpServer(resolved, {
          onToolsListed:
            listing &&
            (() => {
              listing.succeeded = true;
            }),
          httpEvents,
          beginActivity,
          profileGpc: req.get("sec-gpc") !== undefined,
          // Transport-local only: authentication is deliberately complete
          // before locale resolution, and neither credential nor viewer grows
          // a display-language field (ADR-0073/0099).
          locale: matchAcceptLanguage(req.get("accept-language") ?? null) ?? DEFAULT_LOCALE,
          // A tool call answered `internal` reaches the tracker from inside
          // the registry, where its error is (`docs/decisions/0266`).
          captureException: Sentry.captureException,
          // What an evaluator is SHOWN — that seat's listing and first
          // instructions — costs one roster read, spent only on the
          // requests that carry them; a `tools/call` reads its own seat inside
          // the registry and nothing here. Never throws: an unreadable roster
          // is the full surface, whose calls are still refused one by one.
          seatSurface: await seatSurfaceForRequest(getDb, resolved, req.body),
          // Announced when the whole answer has left, so an answer that failed
          // or was lost on the way announces nothing.
          onConnected:
            beginActivity &&
            (() => {
              const activity = beginActivity();
              res.once("finish", () => {
                if (res.statusCode === 200) activity?.announce("initialized");
              });
            }),
        });
        const gone = new AbortController();
        res.on("close", () => {
          if (!res.writableFinished) gone.abort();
          void server.close();
        });
        // The handler reports every request it turns away here, a client's
        // mistakes included, so the last one is kept and only a 500, its answer
        // to a failure of its own, is treated as one.
        let reported: Error | undefined;
        const handler = createMcpHandler(() => server, {
          onerror: (error) => {
            reported = error;
          },
          // A subscription is a stream that outlives its request, and nothing
          // here changes to tell of (ADR-0279), so none is taken.
          maxSubscriptions: 0,
        });
        // The conversion builds an address from `Host` and the request's
        // target. Nothing here reads that address, so the handler is given a
        // fixed one, and a `Host` or a target that is no address is no fault of
        // the server's.
        const request = await toWebRequest(
          {
            method: req.method,
            url: "/",
            headers: { ...req.headers, host: "localhost" },
            [Symbol.asyncIterator]: () => req[Symbol.asyncIterator](),
          },
          req.body,
          { signal: gone.signal },
        );
        const answer = await handler.fetch(request, { parsedBody: req.body });
        if (answer.status === 500) throw reported ?? new Error("the MCP handler failed");
        await sendMcpAnswer(answer, res, gone.signal, listing);
      } catch (error) {
        // The server could not be built, or the handler failed. Recorded either
        // way; answered with the same `internal` envelope, without detail, only while MCP
        // has not taken over the response.
        recordMcpInternalFailure({ stage: "server", error, route }, Sentry.captureException);
        if (!res.headersSent) refuseAsHost(req, res, 500, { code: "internal" });
      }
    };
  // Exact-match routes, one guard: the entrances share one brute-force
  // surface, and so one pair of budgets. `route().all()` seats each of the
  // handlers once for every method, so the router holds one parser per
  // entrance where `app.all()` would hold one per HTTP method.
  const candidateHandler = mcpHandler("/mcp", mcpChallenges());
  app
    .route("/mcp")
    .all(
      admitToEntrance("/mcp", "candidate", mcpChallenges()),
      largeMaterialBody(callers, candidateHandler),
      entranceBody,
      candidateHandler,
    );
  app
    .route("/mcp/org")
    .all(
      admitToEntrance("/mcp/org", "employer", orgMcpChallenges()),
      entranceBody,
      mcpHandler("/mcp/org", orgMcpChallenges()),
    );

  // The EE module's routes, in registration order: after every core route
  // and ahead of the error handlers below. Each reads its body with a parser
  // of its own (`mountEditionRoute`), and the app mounts no parser outside a
  // route, so a request that no route serves is answered 404 with nothing of
  // its body read. One log line names everything the bundle mounted and which
  // routes take no credential; with nothing mounted there is no line.
  for (const route of bundleRoutes) mountEditionRoute(app, route, guard);
  if (bundleRoutes.length > 0) console.info(formatEditionRoutesLog(bundleRoutes));

  // Capture errors that escape a route (ADR-0032) — seated HERE, not in
  // server.ts, because express error middleware runs in registration order
  // and the terminal handler below ENDS the chain (it only `next(err)`s on
  // headersSent): appended after `createApp` returned, Sentry's handler
  // would be unreachable and the unknown-error 500s below would leave no
  // server-side trace at all. Sentry's handler only captures (5xx by its
  // default filter) and always delegates via `next(err)`, so the wire shape
  // stays the envelope. Inert without SENTRY_DSN: the SDK only initializes
  // in instrument.mjs (loaded via --import in the start commands), and
  // without a client the handler is a documented no-op.
  Sentry.setupExpressErrorHandler(app);

  // Terminal — after every route AND after Sentry capture, so body-parser
  // failures (413/400/415) and route escapes answer the host's envelope,
  // never express's text/html default page.
  app.use(bodyParserErrorHandler);

  return app;
}
