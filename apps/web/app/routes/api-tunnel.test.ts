import { afterEach, describe, expect, it, vi } from "vitest";
import { action, MAX_ENVELOPE_BYTES, resolveIngestUrl } from "./api-tunnel";

/**
 * The Sentry tunnel must never become an open relay: it forwards only matching
 * DSN envelopes, enforces size limits, and returns no upstream details.
 */

const DSN = "https://abc123@o111.ingest.us.sentry.io/222";

function envelope(header: object): string {
  return `${JSON.stringify(header)}\n{"type":"event"}\n{}`;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("resolveIngestUrl", () => {
  it("resolves only envelopes matching the configured DSN to the ingestion URL", () => {
    expect(resolveIngestUrl(envelope({ dsn: DSN }), DSN)).toBe(
      "https://o111.ingest.us.sentry.io/api/222/envelope/",
    );
  });

  it.each([
    ["foreign DSN", envelope({ dsn: "https://evil@o999.ingest.us.sentry.io/888" })],
    ["missing DSN", envelope({ sent_at: "2026-07-16" })],
    ["non-JSON header", "not-json\n{}"],
    ["array header", "[1,2]\n{}"],
    ["empty string", ""],
  ])("does not forward %s", (_name, body) => {
    expect(resolveIngestUrl(body, DSN)).toBeNull();
  });

  it("rejects nonnumeric DSN project ids", () => {
    const weird = "https://abc@o111.ingest.us.sentry.io/not-a-project";
    expect(resolveIngestUrl(envelope({ dsn: weird }), weird)).toBeNull();
  });
});

describe("action", () => {
  function post(body: string): { request: Request } {
    return { request: new Request("https://example.test/api/tunnel", { method: "POST", body }) };
  }

  it("forwards matching envelopes and returns ingestion status", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", DSN);
    const upstream = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", upstream);
    const response = await action(post(envelope({ dsn: DSN })) as never);
    expect(response.status).toBe(200);
    expect(upstream).toHaveBeenCalledWith(
      "https://o111.ingest.us.sentry.io/api/222/envelope/",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("the size limit is counted in bytes: an envelope within it in characters and over it in bytes is 413", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", DSN);
    const upstream = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", upstream);
    const header = `${JSON.stringify({ dsn: DSN })}\n`;

    // 600,000 characters of three bytes each: under the limit as characters, 1.8 MB as bytes.
    const wide = `${header}${"€".repeat(600_000)}`;
    expect(wide.length).toBeLessThan(MAX_ENVELOPE_BYTES);
    expect(Buffer.byteLength(wide)).toBeGreaterThan(MAX_ENVELOPE_BYTES);
    expect((await action(post(wide) as never)).status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();

    // Exactly the limit in bytes is forwarded; one byte more is not.
    const atLimit = `${header}${"a".repeat(MAX_ENVELOPE_BYTES - header.length)}`;
    expect(Buffer.byteLength(atLimit)).toBe(MAX_ENVELOPE_BYTES);
    expect((await action(post(atLimit) as never)).status).toBe(200);
    expect((await action(post(`${atLimit}a`) as never)).status).toBe(413);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("rejects mismatched DSNs with 400 without forwarding", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", DSN);
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const response = await action(
      post(envelope({ dsn: "https://evil@o9.ingest.us.sentry.io/9" })) as never,
    );
    expect(response.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns 404 without a configured DSN", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "");
    vi.stubEnv("SENTRY_DSN", "");
    const response = await action(post(envelope({ dsn: DSN })) as never);
    expect(response.status).toBe(404);
  });

  it("returns 405 except for POST", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", DSN);
    const response = await action({
      request: new Request("https://example.test/api/tunnel", { method: "GET" }),
    } as never);
    expect(response.status).toBe(405);
  });
});
