import { Agent, type ClientRequest } from "node:http";
import type { Socket } from "node:net";

// Playwright's API request context (`page.request`, `context.request`, the
// `request` fixture) sends through one keep-alive agent per worker process,
// built without a `timeout`. The production web server names its idle window
// in every answer (`Keep-Alive: timeout=5`) and closes the socket one second
// after it. Node's agent lets an idle socket go a second BEFORE the named
// window, but only when the agent has a `timeout` of its own — so the worker
// holds the socket until it reads the server's close, and a request written in
// between dies as `socket hang up` without reaching the app. This module gives
// an agent without a `timeout` the same early release (ADR-0178).
//
// The clock belongs to the idle stretch only. Node leaves a socket's timeout
// armed when the socket is reused, and Playwright destroys any socket of its
// own that reports one — so the clock is taken off again as the socket goes
// back into use, or an answer slower than the clock would be cut.

/** The margin Node's agent keeps before the window a server names. */
const RELEASE_MARGIN_MS = 1_000;

/** What Node's agent reads, and its types leave out. */
type AgentInternals = { options: { timeout?: number } };
type IdleSocket = Socket & {
  _httpMessage?: { res?: { headers: Record<string, string | undefined> } };
};

const nodeKeepSocketAlive = Agent.prototype.keepSocketAlive as (
  this: Agent,
  socket: Socket,
) => boolean;
const nodeReuseSocket = Agent.prototype.reuseSocket;

/**
 * Node's own decision first; then, for an agent with no `timeout`, the clock
 * Node would have armed. The agent's listener on the socket's `timeout` event
 * destroys a socket that is still idle.
 */
function keepSocketAliveWithinTheNamedWindow(this: Agent, socket: IdleSocket): boolean {
  const keep = nodeKeepSocketAlive.call(this, socket);
  if (!keep || (this as unknown as AgentInternals).options.timeout) return keep;
  const named = /^timeout=(\d+)/.exec(socket._httpMessage?.res?.headers["keep-alive"] ?? "")?.[1];
  if (named === undefined) return keep;
  const releaseAfterMs = Number(named) * 1_000 - RELEASE_MARGIN_MS;
  if (releaseAfterMs > 0) socket.setTimeout(releaseAfterMs);
  return keep;
}

/** Back in use: the idle clock comes off before Node applies the request's own timeout, if any. */
function reuseSocketWithoutTheIdleClock(this: Agent, socket: Socket, request: ClientRequest): void {
  nodeReuseSocket.call(this, socket, request);
  if (!(this as unknown as AgentInternals).options.timeout) socket.setTimeout(0);
}

/**
 * Makes every keep-alive agent of this process release an idle socket one
 * second before the window its server named. A Playwright configuration calls
 * it at module scope: the runner loads the configuration in each worker too.
 */
export function releaseIdleSocketsBeforeTheServerCloses(): void {
  Agent.prototype.keepSocketAlive = keepSocketAliveWithinTheNamedWindow as (socket: Socket) => void;
  Agent.prototype.reuseSocket = reuseSocketWithoutTheIdleClock as typeof nodeReuseSocket;
}
