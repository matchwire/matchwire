import { unendingBody } from "@matchwire/vc/testing";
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
import { type FakeConnectorResponse, fakeConnectorFetch } from "./testing";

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
  const respond = async (answer: Omit<FakeConnectorResponse, "status">) => {
    const { impl } = fakeConnectorFetch({
      "https://api.notion.com/v1/x": { status: 200, ...answer },
    });
    return await connectorRequest(
      "https://api.notion.com/v1/x",
      { method: "GET", headers: {} },
      { fetchImpl: impl },
    );
  };

  it("refuses a declared content-length over the cap", async () => {
    const response = await respond({
      body: "ok",
      headers: { "content-length": String(CONNECTOR_FETCH_MAX_BYTES + 1) },
    });
    await expect(readConnectorText(response)).rejects.toThrow(ConnectorContentTooLargeError);
  });

  it.each([
    { kind: "text", read: readConnectorText },
    { kind: "bytes", read: readConnectorBytes },
    { kind: "JSON", read: readConnectorJson },
  ])("stops reading $kind without a declared length at the cap", async ({ read }) => {
    const { body: stream, isCancelled } = unendingBody();
    await expect(read(await respond({ stream }))).rejects.toThrow(ConnectorContentTooLargeError);
    expect(isCancelled()).toBe(true);
  });

  it("reads a body of exactly the cap, counted in bytes", async () => {
    const full = "é".repeat(CONNECTOR_FETCH_MAX_BYTES / 2);
    expect(await readConnectorText(await respond({ body: full }))).toBe(full);
    await expect(readConnectorText(await respond({ body: `${full}a` }))).rejects.toThrow(
      ConnectorContentTooLargeError,
    );
  });

  it("maps unparseable JSON to an API error", async () => {
    await expect(readConnectorJson(await respond({ body: "not-json" }))).rejects.toThrow(
      ConnectorApiError,
    );
    expect(await readConnectorJson(await respond({ body: { ok: true } }))).toEqual({ ok: true });
  });
});
