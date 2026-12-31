import { describe, expect, it } from "vitest";
import {
  exchangeGoogleDriveCode,
  fetchGoogleDriveAccountLabel,
  fetchGoogleDriveFileContent,
  GOOGLE_DRIVE_SCOPE,
  googleDriveAuthorizeUrl,
  refreshGoogleDriveAccessToken,
  revokeGoogleDriveToken,
  searchGoogleDriveFiles,
} from "./google-drive";
import {
  ConnectorApiError,
  ConnectorAuthRevokedError,
  ConnectorContentTooLargeError,
} from "./http";
import { fakeConnectorFetch } from "./testing";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

describe("googleDriveAuthorizeUrl", () => {
  it("carries the read-only scope, offline access, forced consent, and the state", () => {
    const url = new URL(
      googleDriveAuthorizeUrl({
        clientId: "test-client",
        redirectUri: "https://app.example.com/org/connections/google_drive/callback",
        state: "nonce-1",
      }),
    );
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("scope")).toBe(GOOGLE_DRIVE_SCOPE);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe("nonce-1");
    expect(url.searchParams.get("response_type")).toBe("code");
  });
});

describe("exchangeGoogleDriveCode", () => {
  it("normalizes the token payload with a derived expiry", async () => {
    const { impl, calls } = fakeConnectorFetch({
      [TOKEN_URL]: {
        status: 200,
        body: {
          access_token: "ya29.test",
          refresh_token: "1//refresh",
          expires_in: 3600,
          scope: GOOGLE_DRIVE_SCOPE,
        },
      },
    });
    const before = Date.now();
    const tokens = await exchangeGoogleDriveCode(
      {
        clientId: "test-client",
        clientSecret: "test-secret",
        code: "code-1",
        redirectUri: "https://app.example.com/cb",
      },
      { fetchImpl: impl },
    );
    expect(tokens.accessToken).toBe("ya29.test");
    expect(tokens.refreshToken).toBe("1//refresh");
    expect(tokens.scope).toBe(GOOGLE_DRIVE_SCOPE);
    expect(tokens.accountLabel).toBeNull();
    expect(tokens.accessTokenExpiresAt?.getTime()).toBeGreaterThanOrEqual(before + 3_599_000);
    const body = new URLSearchParams(calls[0]?.body ?? "");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code-1");
  });
});

describe("refreshGoogleDriveAccessToken", () => {
  const input = { clientId: "test-client", clientSecret: "test-secret", refreshToken: "1//r" };

  it("returns the rotated access token", async () => {
    const { impl } = fakeConnectorFetch({
      [TOKEN_URL]: { status: 200, body: { access_token: "ya29.fresh", expires_in: 3600 } },
    });
    const result = await refreshGoogleDriveAccessToken(input, { fetchImpl: impl });
    expect(result.accessToken).toBe("ya29.fresh");
    expect(result.accessTokenExpiresAt).not.toBeNull();
  });

  it("surfaces invalid_grant as a revoked authorization, other failures as API errors", async () => {
    const revoked = fakeConnectorFetch({
      [TOKEN_URL]: { status: 400, body: { error: "invalid_grant" } },
    });
    await expect(refreshGoogleDriveAccessToken(input, { fetchImpl: revoked.impl })).rejects.toThrow(
      ConnectorAuthRevokedError,
    );
    const flaky = fakeConnectorFetch({ [TOKEN_URL]: { status: 503, body: { error: "backend" } } });
    await expect(
      refreshGoogleDriveAccessToken(input, { fetchImpl: flaky.impl }),
    ).rejects.toMatchObject({ name: "ConnectorApiError", status: 503 });
  });
});

describe("fetchGoogleDriveAccountLabel / revoke", () => {
  it("reads the connected account email", async () => {
    const { impl } = fakeConnectorFetch({
      "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)": {
        status: 200,
        body: { user: { emailAddress: "recruiting@example.com" } },
      },
    });
    expect(await fetchGoogleDriveAccountLabel({ accessToken: "t" }, { fetchImpl: impl })).toBe(
      "recruiting@example.com",
    );
  });

  it("posts the token to the revoke endpoint", async () => {
    const { impl, calls } = fakeConnectorFetch({
      "https://oauth2.googleapis.com/revoke": { status: 200, body: "" },
    });
    await revokeGoogleDriveToken({ token: "1//r" }, { fetchImpl: impl });
    expect(calls[0]?.body).toBe("token=1%2F%2Fr");
  });
});

describe("searchGoogleDriveFiles", () => {
  it("builds an escaped name-contains query over importable mimes and maps {ref,label}", async () => {
    const { impl, calls } = fakeConnectorFetch({
      "https://www.googleapis.com/drive/v3/files?*": {
        status: 200,
        body: { files: [{ id: "file-1", name: "Job posting.docx" }] },
      },
    });
    const results = await searchGoogleDriveFiles(
      { accessToken: "t", query: "engineer's memo" },
      { fetchImpl: impl },
    );
    expect(results).toEqual([{ ref: "file-1", label: "Job posting.docx" }]);
    const q = new URL(calls[0]?.url ?? "").searchParams.get("q") ?? "";
    expect(q).toContain("name contains 'engineer\\'s memo'");
    expect(q).toContain("trashed = false");
    expect(q).toContain("application/vnd.google-apps.document");
    expect(new URL(calls[0]?.url ?? "").searchParams.get("pageSize")).toBe("20");
  });

  it("maps a 401 to an API error the caller classifies", async () => {
    const { impl } = fakeConnectorFetch({
      "https://www.googleapis.com/drive/v3/files?*": { status: 401, body: {} },
    });
    await expect(
      searchGoogleDriveFiles({ accessToken: "t", query: "x" }, { fetchImpl: impl }),
    ).rejects.toMatchObject({ name: "ConnectorApiError", status: 401 });
  });
});

describe("fetchGoogleDriveFileContent", () => {
  const metaUrl = "https://www.googleapis.com/drive/v3/files/file-1?fields=name,mimeType,size";

  it("exports a native Google Doc as text", async () => {
    const { impl } = fakeConnectorFetch({
      [metaUrl]: {
        status: 200,
        body: { name: "Job description", mimeType: "application/vnd.google-apps.document" },
      },
      "https://www.googleapis.com/drive/v3/files/file-1/export?mimeType=text%2Fplain": {
        status: 200,
        body: "Body text",
      },
    });
    expect(
      await fetchGoogleDriveFileContent(
        { accessToken: "t", fileId: "file-1" },
        { fetchImpl: impl },
      ),
    ).toEqual({ kind: "text", text: "Body text" });
  });

  it("downloads document mimes as bytes with the extractor's extension", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const { impl } = fakeConnectorFetch({
      [metaUrl]: {
        status: 200,
        body: { name: "Job posting.pdf", mimeType: "application/pdf", size: "3" },
      },
      "https://www.googleapis.com/drive/v3/files/file-1?alt=media": { status: 200, bytes },
    });
    const content = await fetchGoogleDriveFileContent(
      { accessToken: "t", fileId: "file-1" },
      { fetchImpl: impl },
    );
    expect(content).toEqual({ kind: "bytes", bytes, extension: ".pdf" });
  });

  it("refuses oversize from metadata before any download", async () => {
    const { impl, calls } = fakeConnectorFetch({
      [metaUrl]: {
        status: 200,
        body: { name: "big.pdf", mimeType: "application/pdf", size: String(3 * 1024 * 1024) },
      },
    });
    await expect(
      fetchGoogleDriveFileContent({ accessToken: "t", fileId: "file-1" }, { fetchImpl: impl }),
    ).rejects.toThrow(ConnectorContentTooLargeError);
    expect(calls).toHaveLength(1);
  });

  it("reports an unimportable mime honestly instead of downloading", async () => {
    const { impl } = fakeConnectorFetch({
      [metaUrl]: {
        status: 200,
        body: { name: "sheet", mimeType: "application/vnd.google-apps.spreadsheet" },
      },
    });
    expect(
      await fetchGoogleDriveFileContent(
        { accessToken: "t", fileId: "file-1" },
        { fetchImpl: impl },
      ),
    ).toEqual({ kind: "unsupported", mimeType: "application/vnd.google-apps.spreadsheet" });
  });

  it("maps a 404 to an API error", async () => {
    const { impl } = fakeConnectorFetch({ [metaUrl]: { status: 404, body: {} } });
    await expect(
      fetchGoogleDriveFileContent({ accessToken: "t", fileId: "file-1" }, { fetchImpl: impl }),
    ).rejects.toBeInstanceOf(ConnectorApiError);
  });
});
