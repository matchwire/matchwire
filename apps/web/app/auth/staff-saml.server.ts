import { XMLParser } from "fast-xml-parser";
import * as samlifyNamespace from "samlify";
import { STAFF_AUTH_BASE_PATH, type StaffAuth } from "./staff.server";

/**
 * samlify ships CJS whose re-exports defeat Node's static named-export
 * detection: under real ESM (the production server build) `IdPMetadata` is
 * reachable only via `default`, while bundlers surface it as a named
 * export. Resolve whichever shape arrived — the same dance
 * `@better-auth/sso` performs for the same reason.
 */
const samlify =
  typeof samlifyNamespace.IdPMetadata === "function"
    ? samlifyNamespace
    : ((samlifyNamespace as { default?: typeof samlifyNamespace }).default ?? samlifyNamespace);

/**
 * SAML SP support for the staff realm's organization-IdP SSO — the
 * protocol extension over the OIDC foundation in staff-sso.server.ts.
 *
 * Registration is paste-only: the admin supplies the IdP metadata XML and
 * this module extracts what the runtime needs (entityID, HTTP-Redirect SSO
 * endpoint, signing certificate). No server-side metadata-URL fetch — that
 * would open an SSRF surface the slice deliberately avoids.
 */

/** Mirrors the plugin's own register-time cap for IdP metadata documents. */
export const SAML_IDP_METADATA_MAX_BYTES = 100 * 1024;

/** Storage prefix the sso plugin uses for issued AuthnRequest records. */
const SAML_AUTHN_REQUEST_KEY_PREFIX = "saml-authn-request:";

/** ACS form posts beyond this are refused before any parsing work. */
export const SAML_ACS_BODY_MAX_BYTES = 512 * 1024;

export interface ParsedStaffSamlIdpMetadata {
  ok: true;
  /** IdP entityID — becomes the provider row's `issuer`. */
  entityId: string;
  /** HTTP-Redirect SingleSignOnService location (SP-initiated AuthnRequest target). */
  entryPoint: string;
  /** Signing certificate, base64 DER without PEM framing. */
  certificate: string;
}

export type StaffSamlMetadataRefusal = {
  ok: false;
  reason: "invalid_metadata" | "metadata_missing_certificate";
};

const CERTIFICATE_BASE64_PATTERN = /^[A-Za-z0-9+/=]+$/;

/**
 * Parse pasted IdP metadata XML into the registration inputs. Validation is
 * structural (usable entityID + HTTP-Redirect SSO endpoint + signing
 * certificate present) — cryptographic validity of the certificate proves
 * out at the first sign-in's signature check, the same posture as OIDC
 * registration, which never test-drives the pasted client secret either.
 */
export function parseStaffSamlIdpMetadata(
  metadataXml: string,
): ParsedStaffSamlIdpMetadata | StaffSamlMetadataRefusal {
  const xml = metadataXml.trim();
  if (xml === "" || Buffer.byteLength(xml, "utf8") > SAML_IDP_METADATA_MAX_BYTES) {
    return { ok: false, reason: "invalid_metadata" };
  }
  let entityId: unknown;
  let ssoService: unknown;
  let certificates: unknown;
  try {
    const meta = samlify.IdPMetadata(xml);
    entityId = meta.getEntityID();
    // SP-initiated sign-in redirects the browser to this endpoint — the
    // HTTP-Redirect binding is the one the plugin's AuthnRequest uses.
    ssoService = meta.getSingleSignOnService("redirect");
    certificates = meta.getX509Certificate("signing");
  } catch {
    return { ok: false, reason: "invalid_metadata" };
  }
  if (
    typeof entityId !== "string" ||
    entityId.trim() === "" ||
    typeof ssoService !== "string" ||
    !isHttpUrl(ssoService)
  ) {
    return { ok: false, reason: "invalid_metadata" };
  }
  const certificate = normalizeCertificate(certificates);
  if (certificate === undefined) return { ok: false, reason: "metadata_missing_certificate" };
  return { ok: true, entityId: entityId.trim(), entryPoint: ssoService, certificate };
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** First signing certificate as clean base64 DER, or undefined when absent
 * or not base64-shaped (whitespace/PEM framing stripped first). */
function normalizeCertificate(certificates: unknown): string | undefined {
  const first = Array.isArray(certificates) ? certificates[0] : certificates;
  if (typeof first !== "string") return undefined;
  const stripped = first.replace(/-----(?:BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
  if (stripped === "" || !CERTIFICATE_BASE64_PATTERN.test(stripped)) return undefined;
  return stripped;
}

/**
 * The `saml_config` JSON persisted on the provider row, in the plugin's own
 * persisted shape. Deliberate choices:
 * - `idpMetadata.metadata` carries the full pasted XML — the runtime builds
 *   the IdP from it (multiple certificates keep working), with the
 *   extracted `entryPoint`/`cert` as the documented fallback pair.
 * - NO `callbackUrl`: every consumer then falls back to the request-derived
 *   `${baseURL}/sso/saml2/sp/acs/:providerId`, which is the pinless-posture
 *   requirement AND the exact Recipient the ACS validates.
 * - `spMetadata.entityID` pins the SP identity (audience restriction target);
 *   without it the plugin would reuse the IdP's entityID as the SP's.
 * - `wantAssertionsSigned` shapes the advertised SP metadata AND, since
 *   better-auth 1.7, is enforced at the ACS: the Assertion itself must carry
 *   the IdP's signature (a response-only signature is refused as
 *   `SAML_ASSERTION_SIGNATURE_REQUIRED`) — the posture every IdP that reads
 *   the metadata already honours.
 */
export function buildStaffSamlConfig(input: {
  metadataXml: string;
  parsed: ParsedStaffSamlIdpMetadata;
  spEntityId: string;
}): string {
  return JSON.stringify({
    issuer: input.parsed.entityId,
    entryPoint: input.parsed.entryPoint,
    cert: input.parsed.certificate,
    idpMetadata: { metadata: input.metadataXml.trim() },
    spMetadata: { entityID: input.spEntityId },
    wantAssertionsSigned: true,
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
  });
}

/** SP metadata URL — also the SP entityID by convention; the path is served
 * by the plugin (the one SAML literal removed from the disabled paths). */
export function samlSpMetadataUrl(origin: string, providerId: string): string {
  return `${origin}${STAFF_AUTH_BASE_PATH}/sso/saml2/sp/metadata?providerId=${providerId}`;
}

/** Assertion Consumer Service URL the IdP posts responses to. */
export function samlAcsUrl(origin: string, providerId: string): string {
  return `${origin}${STAFF_AUTH_BASE_PATH}/sso/saml2/sp/acs/${providerId}`;
}

export type SamlAcsGateResult =
  | { kind: "pass"; request: Request }
  | { kind: "refuse"; response: Response };

/**
 * SP-initiated-only gate for SAML ACS posts: the response's
 * `InResponseTo` must correlate to a live AuthnRequest record THIS
 * deployment issued at sign-in, for THIS provider, otherwise the post is
 * refused before the plugin runs — the uniform `/org/signin?sso_error=1`
 * landing, no body of the plugin's parsed. Since @better-auth/sso 1.7 the plugin's own
 * InResponseTo arm is live: it CONSUMES the
 * record it wrote at sign-in, refuses an unknown or replayed one and a
 * provider mismatch, and refuses unsolicited responses under its default
 * `allowIdpInitiated: false` — so one AuthnRequest admits exactly one
 * response (the SAML profile's bearer semantics) through the plugin, and
 * this gate only PEEKS at the record. Consuming here would starve the
 * plugin's arm.
 *
 * The body is read (bounded) and re-attached to a fresh Request; the gate
 * only ever reads the `InResponseTo` attribute of the document's ROOT
 * element, via the same XML parser the plugin uses downstream — full
 * parsing and signature verification stay the plugin's job.
 */
export async function gateSamlAcsPost(
  auth: StaffAuth,
  request: Request,
  providerId: string,
): Promise<SamlAcsGateResult> {
  // The POST binding is application/x-www-form-urlencoded. The plugin's ACS
  // endpoint also takes GET and a JSON body, which this gate does not read,
  // so both are refused here.
  const contentType = request.headers.get("content-type") ?? "";
  if (
    request.method !== "POST" ||
    !contentType.toLowerCase().includes("application/x-www-form-urlencoded")
  ) {
    return refuseAcs(request);
  }
  // Declared oversize is refused before the body is buffered at all.
  const declaredLength = Number(request.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declaredLength) && declaredLength > SAML_ACS_BODY_MAX_BYTES) {
    return refuseAcs(request);
  }
  const body = await request.text();
  if (Buffer.byteLength(body, "utf8") > SAML_ACS_BODY_MAX_BYTES) return refuseAcs(request);
  const samlResponse = new URLSearchParams(body).get("SAMLResponse");
  if (samlResponse === null || samlResponse === "") return refuseAcs(request);
  const inResponseTo = extractInResponseTo(samlResponse);
  if (inResponseTo === undefined) return refuseAcs(request);
  const record = await peekAuthnRequestRecord(auth, inResponseTo);
  if (record === undefined || record.providerId !== providerId) return refuseAcs(request);
  return {
    kind: "pass",
    request: new Request(request.url, { method: request.method, headers: request.headers, body }),
  };
}

/** Conservative shape guard for correlation ids before the storage lookup. */
const AUTHN_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,256}$/;

/**
 * The root element's `InResponseTo`, or undefined.
 *
 * Parsed, never pattern-matched: a comment or processing instruction in the
 * prolog can carry text that LOOKS like a `<Response …>` start tag, and it
 * sits outside the signed element — so a textual first-match read would
 * correlate against attacker-chosen bytes while the signature still
 * verifies over the real (unsolicited) response. Reading the parsed root
 * also keeps a nested `SubjectConfirmationData` out of reach, and
 * `removeNSPrefix` makes the lookup namespace-agnostic — the same options
 * the plugin's own assertion-id extraction uses.
 */
function extractInResponseTo(samlResponse: string): string | undefined {
  const decoded = Buffer.from(samlResponse.replace(/\s+/g, ""), "base64").toString("utf8");
  let parsed: Record<string, unknown>;
  try {
    parsed = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      removeNSPrefix: true,
    }).parse(decoded) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const root: unknown = parsed.Response;
  const isRootNotRecord = typeof root !== "object" || root === null || Array.isArray(root);
  if (isRootNotRecord) return undefined;
  const id = (root as Record<string, unknown>)["@_InResponseTo"];
  if (typeof id !== "string" || !AUTHN_REQUEST_ID_PATTERN.test(id)) return undefined;
  return id;
}

async function peekAuthnRequestRecord(
  auth: StaffAuth,
  inResponseTo: string,
): Promise<{ providerId: string } | undefined> {
  // internalAdapter reads the record the way the plugin wrote it (the
  // verification table, through the library's own identifier handling). A
  // read, never a consume: the plugin consumes the record itself.
  const context = await auth.$context;
  const record: { value?: unknown } | null = await context.internalAdapter.findVerificationValue(
    `${SAML_AUTHN_REQUEST_KEY_PREFIX}${inResponseTo}`,
  );
  if (record === null || typeof record.value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(record.value);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    // Expiry rides in the plugin's own record value as epoch MILLISECONDS —
    // the integration suite pins that unit against a freshly stored record,
    // because seconds here would refuse every SAML sign-in as expired.
    const { providerId, expiresAt } = parsed as { providerId?: unknown; expiresAt?: unknown };
    if (typeof providerId !== "string") return undefined;
    if (typeof expiresAt !== "number" || expiresAt <= Date.now()) return undefined;
    return { providerId };
  } catch {
    return undefined;
  }
}

function refuseAcs(request: Request): SamlAcsGateResult {
  // Same landing spot as every other SSO refusal the user can reach — the
  // /org/signin banner; reasons stay server-side (log-only posture).
  const location = new URL("/org/signin?sso_error=1", request.url);
  return {
    kind: "refuse",
    response: new Response(null, { status: 303, headers: { location: location.toString() } }),
  };
}
