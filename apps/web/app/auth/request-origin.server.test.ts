import { describe, expect, it } from "vitest";
import { APIError } from "better-auth/api";
import {
  countPageAction,
  refusedAuthAnswerAsError,
  requestOriginTrust,
} from "./request-origin.server";

function requestWith(headers: Record<string, string>): Request {
  return new Request("http://internal.invalid/signin", { method: "POST", headers });
}

describe("requestOriginTrust", () => {
  it("returns [] without a request (server-side calls have nothing to trust)", () => {
    expect(requestOriginTrust()).toEqual([]);
    expect(requestOriginTrust(undefined)).toEqual([]);
  });

  it("returns both schemes of the Host header (TLS-terminating proxies hide https)", () => {
    expect(requestOriginTrust(requestWith({ host: "localhost:5173" }))).toEqual([
      "http://localhost:5173",
      "https://localhost:5173",
    ]);
    expect(requestOriginTrust(requestWith({ host: "app.matchwire.ai" }))).toEqual([
      "http://app.matchwire.ai",
      "https://app.matchwire.ai",
    ]);
  });

  it("prefers a validated X-Forwarded-Host over Host (first hop of a comma list)", () => {
    expect(
      requestOriginTrust(
        requestWith({ host: "10.0.0.7:8080", "x-forwarded-host": "app.matchwire.ai" }),
      ),
    ).toEqual(["http://app.matchwire.ai", "https://app.matchwire.ai"]);
    expect(
      requestOriginTrust(
        requestWith({
          host: "10.0.0.7:8080",
          "x-forwarded-host": "app.matchwire.ai, proxy.internal",
        }),
      ),
    ).toEqual(["http://app.matchwire.ai", "https://app.matchwire.ai"]);
  });

  it("falls back to Host when X-Forwarded-Host fails validation", () => {
    expect(
      requestOriginTrust(
        requestWith({ host: "localhost:5173", "x-forwarded-host": "evil.example/phish path" }),
      ),
    ).toEqual(["http://localhost:5173", "https://localhost:5173"]);
  });

  it("returns [] when the host is missing or never validates (no minted origins)", () => {
    // Undici always sends SOME Host on real requests; construct the empty
    // case via a deleted header to pin the contract regardless.
    const request = requestWith({});
    request.headers.delete("host");
    expect(requestOriginTrust(request)).toEqual([]);
    const junk = requestWith({});
    junk.headers.delete("host");
    junk.headers.set("x-forwarded-host", "https://evil.example");
    expect(requestOriginTrust(junk)).toEqual([]);
  });

  it("refuses an out-of-range port (falls back to Host / mints nothing)", () => {
    expect(
      requestOriginTrust(
        requestWith({ host: "localhost:5173", "x-forwarded-host": "evil.example:70000" }),
      ),
    ).toEqual(["http://localhost:5173", "https://localhost:5173"]);
    expect(requestOriginTrust(requestWith({ host: "localhost:65536" }))).toEqual([]);
    expect(requestOriginTrust(requestWith({ host: "localhost:65535" }))).toEqual([
      "http://localhost:65535",
      "https://localhost:65535",
    ]);
  });

  it("accepts IPv4 and bracketed IPv6 hosts", () => {
    expect(requestOriginTrust(requestWith({ host: "127.0.0.1:3000" }))).toEqual([
      "http://127.0.0.1:3000",
      "https://127.0.0.1:3000",
    ]);
    expect(requestOriginTrust(requestWith({ host: "[::1]:5173" }))).toEqual([
      "http://[::1]:5173",
      "https://[::1]:5173",
    ]);
  });
});

describe("refusedAuthAnswerAsError", () => {
  it.each([
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [409, "BAD_REQUEST"],
    [503, "INTERNAL_SERVER_ERROR"],
  ])("keeps the answer's status %i and body, under the library's name %s", async (status, name) => {
    const body = { code: "A_CODE", message: "a message", relayed: true };
    const error = await refusedAuthAnswerAsError(Response.json(body, { status }));
    expect(error).toBeInstanceOf(APIError);
    expect(error.statusCode).toBe(status);
    expect(error.status).toBe(name);
    expect(error.body).toEqual(body);
  });

  it("carries no body for an answer without JSON", async () => {
    const error = await refusedAuthAnswerAsError(new Response("Not Found", { status: 404 }));
    expect(error.statusCode).toBe(404);
    expect(error.body?.code).toBeUndefined();
  });
});

describe("countPageAction", () => {
  const page = () =>
    new Request("http://internal.invalid/reset-password", {
      method: "POST",
      headers: {
        "x-forwarded-for": "198.51.100.7",
        "x-forwarded-host": "jobs.example.test",
        "x-forwarded-proto": "https",
        cookie: "a=b",
      },
    });
  const realm = (answer: Response) => {
    const handed: Request[] = [];
    return {
      handed,
      handler: async (request: Request) => {
        handed.push(request);
        return answer;
      },
    };
  };

  it("hands the realm's router a POST for the action's counting endpoint, on the public origin and with the page's headers", async () => {
    const auth = realm(Response.json({ counted: true }));
    expect(await countPageAction(auth, page(), "/api/auth", "reset-password")).toBe("within");
    expect(auth.handed).toHaveLength(1);
    const [handed] = auth.handed;
    expect([handed?.method, handed?.url]).toEqual([
      "POST",
      "https://jobs.example.test/api/auth/page-action/reset-password",
    ]);
    expect(handed?.headers.get("x-forwarded-for")).toBe("198.51.100.7");
    expect(handed?.headers.get("cookie")).toBe("a=b");
    expect(await handed?.json()).toEqual({});
  });

  it("names the router's 429 as a count that is used up", async () => {
    const auth = realm(Response.json({ message: "Too many requests." }, { status: 429 }));
    expect(await countPageAction(auth, page(), "/api/org-auth", "change-password")).toBe("used-up");
  });

  it.each([400, 403, 404, 422])(
    "names the router's client error %i as a refusal of the request itself",
    async (status) => {
      const auth = realm(Response.json({ code: "A_CODE", message: "a message" }, { status }));
      expect(await countPageAction(auth, page(), "/api/org-auth", "change-password")).toBe(
        "refused",
      );
    },
  );

  it.each([
    ["a server error", new Response(null, { status: 500 }), 500],
    ["an unavailable server", new Response(null, { status: 503 }), 503],
    ["a redirect", new Response(null, { status: 302, headers: { location: "/" } }), 302],
    ["a 200 without a body", new Response(null, { status: 200 }), 200],
    ["a 200 with another body", Response.json({ ok: true }), 200],
    ["another success status", Response.json({ counted: true }, { status: 201 }), 201],
  ])("throws for %s, which is a fault and no refusal", async (_name, answer, status) => {
    await expect(
      countPageAction(realm(answer), page(), "/api/org-auth", "change-password"),
    ).rejects.toThrow(
      `auth router answered ${status} for /api/org-auth/page-action/change-password`,
    );
  });
});
