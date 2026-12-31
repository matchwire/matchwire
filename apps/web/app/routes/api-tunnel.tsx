import type { Route } from "./+types/api-tunnel";

/**
 * Same-origin Sentry envelope tunnel for clients whose direct ingest requests may
 * be blocked.
 *
 * To avoid becoming an open relay, forwarding requires the envelope DSN to match
 * the configured public DSN. Requests are size-bounded and gain no capability
 * beyond posting directly to that project.
 */

/** Envelope byte limit; replay payloads are not supported. */
export const MAX_ENVELOPE_BYTES = 1024 * 1024;

/**
 * Returns the ingest URL only for a valid envelope whose DSN exactly matches the
 * configured DSN. Every malformed or mismatched input returns null.
 */
export function resolveIngestUrl(envelope: string, allowedDsn: string): string | null {
  const newline = envelope.indexOf("\n");
  const headerLine = newline === -1 ? envelope : envelope.slice(0, newline);
  let header: unknown;
  try {
    header = JSON.parse(headerLine);
  } catch {
    return null;
  }
  if (typeof header !== "object" || header === null) return null;
  const dsn = (header as { dsn?: unknown }).dsn;
  if (typeof dsn !== "string" || dsn !== allowedDsn) return null;
  let parsed: URL;
  try {
    parsed = new URL(allowedDsn);
  } catch {
    return null;
  }
  // Supported DSN shape: https://<publicKey>@<host>/<projectId>
  const projectId = parsed.pathname.replace(/^\//, "");
  if (!/^\d+$/.test(projectId)) return null;
  return `https://${parsed.host}/api/${projectId}/envelope/`;
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  // Infrastructure provides the same DSN at build and runtime; prefer the
  // browser-visible value so validation matches emitted envelopes.
  const allowedDsn = process.env.VITE_SENTRY_DSN ?? process.env.SENTRY_DSN;
  if (allowedDsn === undefined || allowedDsn === "") {
    return new Response(null, { status: 404 });
  }
  // Counted in bytes, as the limit is named.
  const envelope = await request.text();
  if (Buffer.byteLength(envelope) > MAX_ENVELOPE_BYTES) {
    return new Response(null, { status: 413 });
  }
  const ingestUrl = resolveIngestUrl(envelope, allowedDsn);
  if (ingestUrl === null) {
    return new Response(null, { status: 400 });
  }
  try {
    const upstream = await fetch(ingestUrl, {
      method: "POST",
      body: envelope,
      headers: { "Content-Type": "application/x-sentry-envelope" },
    });
    return new Response(null, { status: upstream.status });
  } catch {
    // Let the client retry an unreachable ingest endpoint without exposing details.
    return new Response(null, { status: 502 });
  }
}
