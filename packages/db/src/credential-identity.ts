/**
 * What a live credential resolves to, whichever store answered:
 * the shape the core's credential seam (`@matchwire/mcp`'s
 * `resolveViewerContext`) and its OAuth stores share, and the one the EE
 * module's Bearer keys are read into. The key store itself lives in the
 * EE module; these types are the core's because every entrance reads them.
 */

/**
 * Which product face a credential speaks for (ADR-0170). Decided by the
 * RESOLUTION PATH, never stored and never inferred from the persona binding:
 * a Bearer `mw_sk_*` key is an employer-face credential, a candidate-realm
 * OAuth access token is a candidate-face one. Orthogonal to binding — realm
 * is WHICH FACE, `personId` is WHO the caller acts as.
 */
export type CredentialRealm = "candidate" | "employer";

/**
 * Which stored credential a resolution rode, by row id — what a write that
 * attributes itself to the credential (ADR-0080; the external-publication
 * history, ADR-0082) records. `api` names `api_credentials.id`; `oauth`
 * names the staff access-token row with the user and client it was minted
 * for. The candidate-realm OAuth store has no employer-side attribution and
 * resolves `null` — a state the reference builders refuse rather than guess.
 */
export type ResolvedCredentialIdentity =
  | { kind: "api"; credentialId: string }
  | { kind: "oauth"; credentialId: string; userId: string; clientId: string };

/**
 * The caller identity + permission model a live credential resolves to.
 *
 * `organizationId` is OPTIONAL, and for the same reason `realm` is mandatory
 * (ADR-0170), read the other way round: a state that means the dangerous thing
 * must not be expressible. On this axis the dangerous state is "no
 * organization, recorded as if there were one" — and a non-optional field
 * forced exactly that, because a candidate belongs to no organization
 * (ADR-0070). An employer credential's organization is a real
 * `api_credentials` column and is always present; the candidate-realm OAuth
 * path has none to give, and now says so instead of anchoring on a guess.
 */
export interface ResolvedCredential {
  readonly mcpPrincipal?: import("@matchwire/edition").McpPrincipal;
  readonly issuedAt?: string;
  /** The credential's organization — the employer face only (ADR-0070). */
  organizationId?: string;
  /** The stored credential row this resolution rode, or `null` for the candidate face. */
  identity: ResolvedCredentialIdentity | null;
  /**
   * The OAuth client a candidate-face token was minted for. It is not an
   * attribution (`identity` stays `null` on that face): a delivery endpoint
   * records it so that revoking the connection deletes the endpoint
   * (ADR-0106). The staff store and the key store leave it out.
   */
  oauthClientId?: string;
  /** The candidate token row to lock when the app registers an endpoint. */
  oauthAccessTokenId?: string;
  subjectToken: string;
  /** Granted scopes verbatim (scope strings as minted, or `["*"]`; `[]` = deny-all). */
  scopes: readonly string[];
  /** The bound persona, or `null` for an unbound organization service key. */
  personId: string | null;
  /**
   * Which face this credential speaks for. MANDATORY so every resolver is
   * forced by the type to state it — there is no path that leaves it unset,
   * and no default that could quietly answer wrong (ADR-0170).
   */
  realm: CredentialRealm;
}
