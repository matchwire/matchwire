import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { describe, expect, it } from "vitest";
import {
  isMcpOAuthCimdMetadataUrlAllowed,
  MCP_OAUTH_CIMD_METADATA_PROFILE,
  mcpOAuthCimd,
  mcpOAuthCimdOptions,
} from "./mcp-oauth-cimd.server";

describe("mcpOAuthCimdOptions", () => {
  it("AC10: the package's Node transport by identity, the mcp-2026-07-28 profile, and nothing else tuned", () => {
    const options = mcpOAuthCimdOptions();
    expect(options.fetchClientMetadataResource).toBe(fetchClientMetadataResource);
    expect(options.metadataProfile).toBe("mcp-2026-07-28");
    expect(MCP_OAUTH_CIMD_METADATA_PROFILE).toBe("mcp-2026-07-28");
    // Every other option stays at the package default: the key set is
    // exactly the three this module owns.
    expect(Object.keys(options).sort()).toEqual([
      "fetchClientMetadataResource",
      "isMetadataDocumentUrlAllowed",
      "metadataProfile",
    ]);
  });

  it("builds the cimd plugin (id pinned by the realm tests' plugin lists)", () => {
    expect(mcpOAuthCimd().id).toBe("cimd");
  });
});

describe("isMetadataDocumentUrlAllowed — matchwire's hostname policy before any resolution (AC5)", () => {
  const refused = [
    // What the package would resolve first: names no public CA can certify.
    "https://mcp.corp/c.json",
    "https://ai.internal/c.json",
    "https://box.lan/c.json",
    "https://intranet/c.json",
    "https://printer.local/c.json",
    "https://nas.home.arpa/c.json",
    // Embedded credentials.
    "https://user:pw@client.example/c.json",
    // Literals the package refuses too — both lines agree.
    "https://10.0.0.1/c.json",
    "https://127.0.0.1/c.json",
    "https://169.254.169.254/c.json",
    "https://[::1]/c.json",
    "https://100.64.0.1/c.json",
    // Not https at all.
    "http://client.example/c.json",
    "not a url",
  ];

  it.each(refused)("refuses %s", (url) => {
    expect(isMcpOAuthCimdMetadataUrlAllowed(url)).toBe(false);
  });

  it("admits a public HTTPS document URL", () => {
    expect(isMcpOAuthCimdMetadataUrlAllowed("https://client.example/mcp/client.json")).toBe(true);
    expect(isMcpOAuthCimdMetadataUrlAllowed("https://app.example.com/oauth/client")).toBe(true);
  });

  it("the plugin's hook is the same policy, applied to the client_id URL it is handed", () => {
    const hook = mcpOAuthCimdOptions().isMetadataDocumentUrlAllowed;
    expect(hook).toBeDefined();
    const context = {} as Parameters<NonNullable<typeof hook>>[1];
    expect(hook?.("https://mcp.corp/c.json", context)).toBe(false);
    expect(hook?.("https://client.example/c.json", context)).toBe(true);
  });
});

describe("the real transport refuses before any socket (AC9)", () => {
  // Port 1 listens nowhere: had the transport opened a socket, the rejection
  // would be the socket's ECONNREFUSED (an Error with a `code`), not the
  // transport's own TypeError. The resolver check — every answer for
  // `localhost` is loopback — is what fires, and it fires first.
  it("a hostname resolving to loopback is refused by the resolver check, before a connection", async () => {
    const attempt = fetchClientMetadataResource(new URL("https://localhost:1/c.json"));
    await expect(attempt).rejects.toBeInstanceOf(TypeError);
    await expect(attempt).rejects.toThrow(
      "metadata hostname must resolve only to public-routable addresses",
    );
    await expect(attempt).rejects.not.toHaveProperty("code");
  });

  it("a non-HTTPS URL is refused", async () => {
    await expect(fetchClientMetadataResource("http://client.example/c.json")).rejects.toThrow(
      "CIMD Node transport requires an HTTPS URL",
    );
  });

  it("a method other than GET or HEAD is refused", async () => {
    await expect(
      fetchClientMetadataResource("https://client.example/c.json", { method: "POST" }),
    ).rejects.toThrow("CIMD Node transport supports only GET and HEAD");
  });
});
