import { describe, expect, it } from "vitest";
import {
  assertPinnedConnectorUrl,
  CONNECTOR_FETCH_MAX_BYTES,
  ConnectorApiError,
  ConnectorContentTooLargeError,
  connectorRequest,
  readConnectorBytes,
  readConnectorJson,
  readConnectorText,
} from "./http";
import { fakeConnectorFetch } from "./testing";

describe("assertPinnedConnectorUrl", () => {
  it("accepts exactly the pinned provider hosts over https", () => {
    expect(assertPinnedConnectorUrl("https://www.googleapis.com/drive/v3/files").hostname).toBe(
      "www.googleapis.com",
    );
    expect(assertPinnedConnectorUrl("https://api.notion.com/v1/search").hostname).toBe(
      "api.notion.com",
    );
  });

  it("refuses derived hosts, subdomain tricks, and non-https before any request", () => {
    for (const target of [
      "https://evil.example.com/token",
      "https://api.notion.com.evil.example/v1",
      "https://drive.google.com/file",
      "http://www.googleapis.com/drive/v3/files",
    ]) {
      expect(() => assertPinnedConnectorUrl(target)).toThrow("pinned provider host");
    }
  });
});

describe("connectorRequest", () => {
  it("never follows a redirect — a 3xx is refused as an API error", async () => {
    const { impl } = fakeConnectorFetch({
      "https://www.googleapis.com/drive/v3/files": {
        status: 302,
        headers: { location: "https://evil.example.com/" },
      },
    });
    await expect(
      connectorRequest(
        "https://www.googleapis.com/drive/v3/files",
        { method: "GET", headers: {} },
        { fetchImpl: impl },
      ),
    ).rejects.toThrow(ConnectorApiError);
  });

  it("refuses an unpinned target without calling the seam", async () => {
    const { impl, calls } = fakeConnectorFetch({});
    await expect(
      connectorRequest(
        "https://evil.example.com/",
        { method: "GET", headers: {} },
        { fetchImpl: impl },
      ),
    ).rejects.toThrow("pinned provider host");
    expect(calls).toHaveLength(0);
  });
});

describe("capped reads", () => {
  const respond = async (body: unknown, headers: Record<string, string> = {}) => {
    const { impl } = fakeConnectorFetch({
      "https://api.notion.com/v1/x": { status: 200, body, headers },
    });
    return await connectorRequest(
      "https://api.notion.com/v1/x",
      { method: "GET", headers: {} },
      { fetchImpl: impl },
    );
  };

  it("refuses a declared content-length over the cap", async () => {
    const response = await respond("ok", {
      "content-length": String(CONNECTOR_FETCH_MAX_BYTES + 1),
    });
    await expect(readConnectorText(response)).rejects.toThrow(ConnectorContentTooLargeError);
  });

  it("re-measures the body after buffering (text and bytes)", async () => {
    const oversized = "a".repeat(CONNECTOR_FETCH_MAX_BYTES + 1);
    await expect(readConnectorText(await respond(oversized))).rejects.toThrow(
      ConnectorContentTooLargeError,
    );
    await expect(readConnectorBytes(await respond(oversized))).rejects.toThrow(
      ConnectorContentTooLargeError,
    );
    expect(await readConnectorText(await respond("small"))).toBe("small");
  });

  it("maps unparseable JSON to an API error", async () => {
    await expect(readConnectorJson(await respond("not-json"))).rejects.toThrow(ConnectorApiError);
    expect(await readConnectorJson(await respond({ ok: true }))).toEqual({ ok: true });
  });
});
