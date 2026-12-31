import {
  type CredentialRealm,
  type Database,
  type ResolvedCredential,
  type ResolvedCredentialIdentity,
  resolveOAuthAccessToken,
  resolveStaffOAuthAccessToken,
} from "@matchwire/db";
import {
  type McpPrincipal,
  hasExtension,
  mcpActivitySlot,
  resolveBearerKey,
} from "@matchwire/edition";
import type { CallerContext } from "@matchwire/schema";
import type { ToolCredential } from "./tool";

/**
 * Per-caller identity resolution (ADR-0073/0105): a presented
 * bearer secret → the ONE `CallerContext` every tool sees, PLUS the
 * credential's permission model (scopes, persona binding). The permission
 * fields ride alongside for the ONE enforcement point in
 * `registerProductTool` and the REST scope checks.
 * `null` = unknown OR revoked OR expired, deliberately indistinguishable.
 *
 * `viewer` is a {@link CallerContext}, not a `ViewerContext`: an organization
 * is a property of the EMPLOYER face, so the resolved shape has to be able to
 * describe a caller without one (a candidate belongs to no organization,
 * ADR-0070). An organization-narrowed read is reached from here only through
 * `employerViewer` (`employer-viewer.ts`) — the type is what forces that
 * detour, whatever a given store happens to resolve today.
 *
 * THREE resolution paths, one Authorization header seam (the OAuth
 * promotion ADR-0073 reserved): the edition's Bearer key slot is asked first
 * (`resolveBearerKey` — community holds no key store and answers
 * null; the EE module answers from its own), and a miss falls through to the
 * OAuth access-token store(s) the CALLER's entrance declares. All
 * paths land on the same {@link ResolvedViewer}; failures stay one uniform
 * null across every consulted store — a caller can never learn which store,
 * if any, knew the string. An answer from the slot that is neither null nor a
 * resolution is the slot's own typed error and reaches the entrance as its
 * "authentication unavailable", never as a caller.
 */
export interface ResolvedViewer {
  mcpPrincipal?: McpPrincipal;
  viewer: CallerContext;
  /** Granted scopes verbatim (`["*"]` = god-key; `[]` = deny-all). */
  scopes: readonly string[];
  /** The bound persona (persons.id), or `null` for an unbound service key. */
  personId: string | null;
  /**
   * Which face the caller speaks for, decided by which store resolved the
   * secret (ADR-0170). Carried verbatim from the resolver — this seam never
   * re-derives it, so a third store must state its own realm to compile.
   */
  realm: CredentialRealm;
  /**
   * The stored credential row the resolution rode (`api_credentials.id`, or
   * the staff access token with its user and client), carried verbatim from
   * the resolver for the writes that attribute themselves to the credential
   * (ADR-0080). `null` is the candidate face, which has no employer-side
   * attribution; absent means a context built without a resolver (tests).
   */
  identity?: ResolvedCredentialIdentity | null;
  /**
   * The OAuth client of a candidate-face connection, carried verbatim from
   * the resolver for the delivery endpoint that records it (ADR-0106).
   * Absent on every other path.
   */
  oauthClientId?: string;
  /** Internal row ID for rechecking the original grant during registration. */
  oauthAccessTokenId?: string;
}

/** The {@link ToolCredential} slice of a resolution — what `ToolContext` carries. */
export function toolCredentialOf(resolved: ResolvedViewer): ToolCredential {
  return {
    scopes: resolved.scopes,
    personId: resolved.personId,
    realm: resolved.realm,
    ...(resolved.identity === undefined ? {} : { identity: resolved.identity }),
    ...(resolved.oauthClientId === undefined ? {} : { oauthClientId: resolved.oauthClientId }),
    ...(resolved.oauthAccessTokenId !== undefined && {
      oauthAccessTokenId: resolved.oauthAccessTokenId,
    }),
  };
}

/**
 * Which OAuth access-token store(s) an entrance consults on a Bearer-key
 * miss — the entrance's AUDIENCE declaration (ADR-0175). Each MCP
 * resource consults only its own realm's store, so a token minted for the
 * other resource misses by TABLE MEMBERSHIP: the RFC 8707 audience is the
 * store itself, with no column to compare and nothing to drift. The REST
 * bearer mirror (`/v1/*`) consults both — it is one surface serving both
 * faces (ADR-0105/0171), and refusing one realm's OAuth there while
 * accepting the other's would split the surface's discipline by credential
 * kind. MANDATORY at every call site: an entrance that cannot
 * name its audience must not compile (the ADR-0170 posture, one seam over).
 */
export type OAuthStoreSelection = "candidate" | "employer" | "both";

/**
 * The edition's key slot, read as a credential: the Bearer key store IS the
 * employer face (ADR-0170) — issuing a key is an organization-membership-gated
 * act, and the candidate face reaches MCP only through OAuth — and the stored
 * row it rode is the `api` identity kind (ADR-0080). Both are literals the
 * path decides, never a column the module could answer differently.
 */
async function resolveBearerKeyCredential(secret: string): Promise<ResolvedCredential | null> {
  const key = await resolveBearerKey(secret);
  return key === null
    ? null
    : {
        organizationId: key.organizationId,
        identity: { kind: "api", credentialId: key.credentialId },
        subjectToken: key.subjectToken,
        scopes: key.scopes,
        personId: key.personId,
        realm: "employer",
      };
}

export async function resolveViewerContext(
  db: Database,
  secret: string,
  oauthStores: OAuthStoreSelection,
): Promise<ResolvedViewer | null> {
  const tokenArgs: Parameters<typeof resolveOAuthAccessToken> =
    oauthStores !== "both" && hasExtension(mcpActivitySlot) ? [db, secret, true] : [db, secret];
  const credential: ResolvedCredential | null =
    (await resolveBearerKeyCredential(secret)) ??
    (oauthStores === "employer" ? null : await resolveOAuthAccessToken(...tokenArgs)) ??
    (oauthStores === "candidate" ? null : await resolveStaffOAuthAccessToken(...tokenArgs));
  return credential === null
    ? null
    : {
        viewer: { organizationId: credential.organizationId, viewerToken: credential.subjectToken },
        scopes: credential.scopes,
        personId: credential.personId,
        realm: credential.realm,
        identity: credential.identity,
        ...(credential.oauthClientId !== undefined && { oauthClientId: credential.oauthClientId }),
        ...(credential.oauthAccessTokenId !== undefined && {
          oauthAccessTokenId: credential.oauthAccessTokenId,
        }),
        ...(credential.mcpPrincipal && { mcpPrincipal: credential.mcpPrincipal }),
      };
}
