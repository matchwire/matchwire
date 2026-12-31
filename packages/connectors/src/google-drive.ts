import { z } from "zod";
import {
  ConnectorApiError,
  ConnectorAuthRevokedError,
  ConnectorContentTooLargeError,
  type ConnectorDeps,
  CONNECTOR_FETCH_MAX_BYTES,
  connectorRequest,
  readConnectorBytes,
  readConnectorJson,
  readConnectorText,
} from "./http";
import { expiryFrom } from "./token-expiry";
import type { ConnectorSearchResult, ConnectorTokenSet } from "./types";

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DRIVE_API = "https://www.googleapis.com/drive/v3";

/** Read-only Drive scope — the in-app picker searches; nothing is ever written. */
export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";

/** Importable non-native mime → the extension the document extractor dispatches on. */
const BINARY_MIME_EXTENSIONS: Record<string, ".pdf" | ".docx" | ".txt" | ".md"> = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "text/plain": ".txt",
  "text/markdown": ".md",
};

const SEARCHABLE_MIME_TYPES = [GOOGLE_DOC_MIME, ...Object.keys(BINARY_MIME_EXTENSIONS)];

const tokenResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
});

const fileListSchema = z.object({
  files: z
    .array(z.object({ id: z.string(), name: z.string() }))
    .optional()
    .default([]),
});

const fileMetadataSchema = z.object({
  name: z.string(),
  mimeType: z.string(),
  // Drive serializes size as a string; absent on native Google formats.
  size: z.string().optional(),
});

/** The consent URL — `access_type=offline&prompt=consent` secures a refresh token. */
export function googleDriveAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_DRIVE_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", input.state);
  return url.href;
}

export async function exchangeGoogleDriveCode(
  input: { clientId: string; clientSecret: string; code: string; redirectUri: string },
  deps: ConnectorDeps = {},
): Promise<ConnectorTokenSet> {
  const payload = await postTokenForm(
    {
      grant_type: "authorization_code",
      code: input.code,
      client_id: input.clientId,
      client_secret: input.clientSecret,
      redirect_uri: input.redirectUri,
    },
    deps,
  );
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? null,
    accessTokenExpiresAt: expiryFrom(payload.expires_in),
    scope: payload.scope ?? null,
    accountLabel: null,
  };
}

/**
 * Refresh-token grant. `invalid_grant` (revoked upstream) surfaces as
 * {@link ConnectorAuthRevokedError} so callers mark the connection invalid
 * instead of retrying.
 */
export async function refreshGoogleDriveAccessToken(
  input: { clientId: string; clientSecret: string; refreshToken: string },
  deps: ConnectorDeps = {},
): Promise<{ accessToken: string; accessTokenExpiresAt: Date | null }> {
  const payload = await postTokenForm(
    {
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      client_id: input.clientId,
      client_secret: input.clientSecret,
    },
    deps,
  );
  return {
    accessToken: payload.access_token,
    accessTokenExpiresAt: expiryFrom(payload.expires_in),
  };
}

/** The connected account's email — the connection card's `account_label`. */
export async function fetchGoogleDriveAccountLabel(
  input: { accessToken: string },
  deps: ConnectorDeps = {},
): Promise<string> {
  const response = await connectorRequest(
    `${DRIVE_API}/about?fields=user(emailAddress)`,
    { method: "GET", headers: bearer(input.accessToken) },
    deps,
  );
  if (response.status !== 200) {
    throw new ConnectorApiError(response.status, "about read failed");
  }
  const payload = z
    .object({ user: z.object({ emailAddress: z.string().optional() }).optional() })
    .parse(await readConnectorJson(response));
  return payload.user?.emailAddress ?? "Google Drive";
}

/** Best-effort revoke on disconnect; a failure never blocks the row delete. */
export async function revokeGoogleDriveToken(
  input: { token: string },
  deps: ConnectorDeps = {},
): Promise<void> {
  await connectorRequest(
    GOOGLE_REVOKE_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: input.token }).toString(),
    },
    deps,
  );
}

/** Name-contains search over the importable mime types, top 20, never persisted. */
export async function searchGoogleDriveFiles(
  input: { accessToken: string; query: string },
  deps: ConnectorDeps = {},
): Promise<ConnectorSearchResult[]> {
  const mimeFilter = SEARCHABLE_MIME_TYPES.map((mime) => `mimeType = '${mime}'`).join(" or ");
  const q = `name contains '${escapeDriveQuery(input.query)}' and trashed = false and (${mimeFilter})`;
  const url = new URL(`${DRIVE_API}/files`);
  url.searchParams.set("q", q);
  url.searchParams.set("pageSize", "20");
  url.searchParams.set("fields", "files(id,name)");
  const response = await connectorRequest(
    url.href,
    { method: "GET", headers: bearer(input.accessToken) },
    deps,
  );
  if (response.status !== 200) {
    throw new ConnectorApiError(response.status, "file search failed");
  }
  const payload = fileListSchema.parse(await readConnectorJson(response));
  return payload.files.map((file) => ({ ref: file.id, label: file.name }));
}

/** What one picked Drive file yields for extraction. */
export type GoogleDriveFileContent =
  | { kind: "text"; text: string }
  /** Binary passthrough — the worker reuses the stored-document extractor on the extension. */
  | { kind: "bytes"; bytes: Uint8Array; extension: ".pdf" | ".docx" | ".txt" | ".md" }
  /** A mime this lane cannot import (Sheets/Slides/images…) — the caller speaks `unsupported_content_type`. */
  | { kind: "unsupported"; mimeType: string };

/**
 * Fetch one file's content: Google Docs export to text/plain; the document
 * mimes download as bytes for the existing extractor; anything else is
 * honestly unsupported. Size is refused from the metadata BEFORE download
 * and re-checked while reading.
 */
export async function fetchGoogleDriveFileContent(
  input: { accessToken: string; fileId: string },
  deps: ConnectorDeps = {},
): Promise<GoogleDriveFileContent> {
  const id = encodeURIComponent(input.fileId);
  const metaResponse = await connectorRequest(
    `${DRIVE_API}/files/${id}?fields=name,mimeType,size`,
    { method: "GET", headers: bearer(input.accessToken) },
    deps,
  );
  if (metaResponse.status !== 200) {
    throw new ConnectorApiError(metaResponse.status, "file metadata read failed");
  }
  const meta = fileMetadataSchema.parse(await readConnectorJson(metaResponse));
  if (meta.size !== undefined && Number(meta.size) > CONNECTOR_FETCH_MAX_BYTES) {
    throw new ConnectorContentTooLargeError();
  }

  if (meta.mimeType === GOOGLE_DOC_MIME) {
    const exportResponse = await connectorRequest(
      `${DRIVE_API}/files/${id}/export?mimeType=${encodeURIComponent("text/plain")}`,
      { method: "GET", headers: bearer(input.accessToken) },
      deps,
    );
    if (exportResponse.status !== 200) {
      throw new ConnectorApiError(exportResponse.status, "document export failed");
    }
    return { kind: "text", text: await readConnectorText(exportResponse) };
  }

  const extension = BINARY_MIME_EXTENSIONS[meta.mimeType];
  if (extension === undefined) return { kind: "unsupported", mimeType: meta.mimeType };
  const response = await connectorRequest(
    `${DRIVE_API}/files/${id}?alt=media`,
    { method: "GET", headers: bearer(input.accessToken) },
    deps,
  );
  if (response.status !== 200) {
    throw new ConnectorApiError(response.status, "file download failed");
  }
  return { kind: "bytes", bytes: await readConnectorBytes(response), extension };
}

async function postTokenForm(
  form: Record<string, string>,
  deps: ConnectorDeps,
): Promise<z.infer<typeof tokenResponseSchema>> {
  const response = await connectorRequest(
    GOOGLE_TOKEN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    },
    deps,
  );
  if (response.status !== 200) {
    const body = await readConnectorText(response).catch(() => "");
    if (body.includes("invalid_grant")) throw new ConnectorAuthRevokedError();
    throw new ConnectorApiError(response.status, "token grant failed");
  }
  return tokenResponseSchema.parse(await readConnectorJson(response));
}

function bearer(accessToken: string): Record<string, string> {
  return { authorization: `Bearer ${accessToken}` };
}

/** Drive's query grammar escapes backslashes and single quotes. */
function escapeDriveQuery(query: string): string {
  return query.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}
