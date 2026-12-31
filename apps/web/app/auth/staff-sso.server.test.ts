import { describe, expect, it } from "vitest";
import {
  buildStaffSamlConfig,
  parseStaffSamlIdpMetadata,
  SAML_IDP_METADATA_MAX_BYTES,
} from "./staff-saml.server";
import {
  decodeJwtClaims,
  entraIssuer,
  entraOidcConfig,
  GOOGLE_SSO_ISSUER,
  googleOidcConfig,
  normalizeIdTokenClaims,
  samlAcsProviderId,
  ssoCallbackProviderId,
  verifySamlAssertionEmail,
  verifySsoClaims,
} from "./staff-sso.server";

/**
 * DB-free acceptance for the SSO claim gate and registration builders: the
 * R4 verification rules (verified flag, exact domain, Google's hd; SAML's
 * exact-domain email gate), the callback/ACS-scope path parsers
 * (fail-closed), the pinned OIDC configs the admin registration writes, and
 * the SAML metadata parse + persisted-config shape.
 */

const google = { issuer: GOOGLE_SSO_ISSUER, domain: "corp.example" };
const entra = {
  issuer: entraIssuer("11111111-1111-4111-8111-111111111111"),
  domain: "corp.example",
};

// Structurally valid base64 — registration validates document structure;
// cryptographic validity proves out at the first sign-in (OIDC parity: the
// pasted client secret is never test-driven either).
const SAMPLE_CERT_B64 = Buffer.from("mw-sample-idp-certificate-der-bytes").toString("base64");

const SAMPLE_IDP_METADATA = `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example/metadata">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
        <ds:X509Data><ds:X509Certificate>${SAMPLE_CERT_B64}</ds:X509Certificate></ds:X509Data>
      </ds:KeyInfo>
    </md:KeyDescriptor>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso/redirect"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

describe("verifySsoClaims", () => {
  it("accepts a verified Google Workspace member of the registered domain", () => {
    expect(
      verifySsoClaims(google, { email: "a@corp.example", emailVerified: true, hd: "corp.example" }),
    ).toBeUndefined();
  });

  it("compares domains case-insensitively", () => {
    expect(
      verifySsoClaims(google, { email: "a@CORP.Example", emailVerified: true, hd: "Corp.EXAMPLE" }),
    ).toBeUndefined();
  });

  it("refuses a missing or shapeless email", () => {
    expect(
      verifySsoClaims(google, { email: undefined, emailVerified: true, hd: "corp.example" }),
    ).toBe("email_missing");
    expect(
      verifySsoClaims(google, { email: "no-at-sign", emailVerified: true, hd: "corp.example" }),
    ).toBe("email_missing");
  });

  it("refuses an unverified email", () => {
    expect(
      verifySsoClaims(google, {
        email: "a@corp.example",
        emailVerified: false,
        hd: "corp.example",
      }),
    ).toBe("email_unverified");
  });

  it("refuses an email outside the registered domain", () => {
    expect(
      verifySsoClaims(google, {
        email: "a@other.example",
        emailVerified: true,
        hd: "other.example",
      }),
    ).toBe("domain_mismatch");
  });

  it("refuses subdomains — exact match only, no suffix inheritance", () => {
    expect(
      verifySsoClaims(google, {
        email: "a@sub.corp.example",
        emailVerified: true,
        hd: "sub.corp.example",
      }),
    ).toBe("domain_mismatch");
  });

  it("Google: refuses when hd is absent (consumer account with a custom domain)", () => {
    expect(
      verifySsoClaims(google, { email: "a@corp.example", emailVerified: true, hd: undefined }),
    ).toBe("hd_mismatch");
  });

  it("Google: refuses an hd of a different workspace", () => {
    expect(
      verifySsoClaims(google, {
        email: "a@corp.example",
        emailVerified: true,
        hd: "other.example",
      }),
    ).toBe("hd_mismatch");
  });

  it("Entra: needs no hd — the issuer is already tenant-scoped", () => {
    expect(
      verifySsoClaims(entra, { email: "a@corp.example", emailVerified: true, hd: undefined }),
    ).toBeUndefined();
  });
});

describe("normalizeIdTokenClaims", () => {
  it("reads email_verified under Google's issuer, strictly", () => {
    expect(
      normalizeIdTokenClaims(google, {
        email: "a@corp.example",
        email_verified: true,
        hd: "corp.example",
      }),
    ).toEqual({ email: "a@corp.example", emailVerified: true, hd: "corp.example" });
    expect(normalizeIdTokenClaims(google, { email_verified: "true" }).emailVerified).toBe(true);
    expect(normalizeIdTokenClaims(google, { email_verified: "false" }).emailVerified).toBe(false);
    expect(normalizeIdTokenClaims(google, {}).emailVerified).toBe(false);
  });

  it("reads xms_edov under Entra — email_verified alone does not count", () => {
    expect(normalizeIdTokenClaims(entra, { xms_edov: true }).emailVerified).toBe(true);
    expect(normalizeIdTokenClaims(entra, { xms_edov: "true" }).emailVerified).toBe(true);
    expect(normalizeIdTokenClaims(entra, { email_verified: true }).emailVerified).toBe(false);
  });
});

describe("decodeJwtClaims", () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

  it("decodes the payload of a three-part token without verifying", () => {
    const jwt = `${encode({ alg: "RS256" })}.${encode({ email: "a@corp.example", hd: "corp.example" })}.sig`;
    expect(decodeJwtClaims(jwt)).toEqual({ email: "a@corp.example", hd: "corp.example" });
  });

  it("returns undefined for malformed tokens and non-object payloads", () => {
    expect(decodeJwtClaims("not-a-jwt")).toBeUndefined();
    expect(decodeJwtClaims("a.b")).toBeUndefined();
    expect(
      decodeJwtClaims(`${encode({})}.${Buffer.from("null").toString("base64url")}.s`),
    ).toBeUndefined();
    expect(decodeJwtClaims(`${encode({})}.${encode([1, 2])}.s`)).toBeUndefined();
    expect(decodeJwtClaims(`${encode({})}.!!!.s`)).toBeUndefined();
  });
});

describe("ssoCallbackProviderId", () => {
  it("extracts the provider id from the per-provider callback path only", () => {
    expect(ssoCallbackProviderId("/api/org-auth/sso/callback/google-abc123")).toBe("google-abc123");
  });

  it("stays out of scope for every other shape (fail-closed)", () => {
    expect(ssoCallbackProviderId("/api/org-auth/sign-in/sso")).toBeUndefined();
    expect(ssoCallbackProviderId("/api/org-auth/sso/callback/")).toBeUndefined();
    expect(ssoCallbackProviderId("/api/org-auth/sso/callback/a/b")).toBeUndefined();
    expect(ssoCallbackProviderId("/api/org-auth/sso/callback/a%2Fb")).toBeUndefined();
    expect(ssoCallbackProviderId("/api/auth/sso/callback/google-abc123")).toBeUndefined();
  });
});

describe("samlAcsProviderId", () => {
  it("extracts the provider id from the ACS path; the 1.6 callback alias is no longer a spelling", () => {
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/sp/acs/saml-abc123")).toBe("saml-abc123");
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/callback/saml-abc123")).toBeUndefined();
  });

  it("never matches SLO, metadata, OIDC callbacks, or malformed ids (fail-closed)", () => {
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/sp/slo/saml-abc123")).toBeUndefined();
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/logout/saml-abc123")).toBeUndefined();
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/sp/metadata")).toBeUndefined();
    expect(samlAcsProviderId("/api/org-auth/sso/callback/google-abc123")).toBeUndefined();
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/sp/acs/")).toBeUndefined();
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/sp/acs/a/b")).toBeUndefined();
    expect(samlAcsProviderId("/api/org-auth/sso/saml2/sp/acs/a%2Fb")).toBeUndefined();
    expect(samlAcsProviderId("/api/auth/sso/saml2/sp/acs/saml-abc123")).toBeUndefined();
  });
});

describe("verifySamlAssertionEmail", () => {
  const provider = { domain: "corp.example" };

  it("accepts an email inside the registered domain, case-insensitively", () => {
    expect(verifySamlAssertionEmail(provider, "a@corp.example")).toBeUndefined();
    expect(verifySamlAssertionEmail(provider, "a@CORP.Example")).toBeUndefined();
  });

  it("refuses a missing or shapeless email (persistent NameIDs are not emails)", () => {
    expect(verifySamlAssertionEmail(provider, undefined)).toBe("email_missing");
    expect(verifySamlAssertionEmail(provider, 42)).toBe("email_missing");
    expect(verifySamlAssertionEmail(provider, "user-123")).toBe("email_missing");
  });

  it("refuses an email outside the registered domain", () => {
    expect(verifySamlAssertionEmail(provider, "a@other.example")).toBe("domain_mismatch");
  });

  it("refuses subdomains — exact match only, unlike the plugin's suffix matching", () => {
    expect(verifySamlAssertionEmail(provider, "a@sub.corp.example")).toBe("domain_mismatch");
  });
});

describe("registration configs", () => {
  it("Google: pinned endpoints, id-token path (no userInfoEndpoint), hd smuggled via image", () => {
    const config = googleOidcConfig("client-id", "client-secret");
    expect(config.issuer).toBe(GOOGLE_SSO_ISSUER);
    expect(config.jwksEndpoint).toBe("https://www.googleapis.com/oauth2/v3/certs");
    expect(config.tokenEndpoint).toBe("https://oauth2.googleapis.com/token");
    // No userInfoEndpoint: the callback must take the jwks-verified id-token
    // path, and all three runtime endpoints are present so no discovery
    // fetch can reintroduce one.
    expect("userInfoEndpoint" in config).toBe(false);
    expect(config.authorizationEndpoint).toBeDefined();
    // Google rejects the plugin's offline_access default.
    expect(config.scopes).toEqual(["openid", "email", "profile"]);
    // The hd claim must reach the user-create hook BEFORE any row exists;
    // image is the one pass-through field (nulled again on write).
    expect(config.mapping.image).toBe("hd");
    expect(config.mapping.emailVerified).toBe("email_verified");
    expect(config.pkce).toBe(true);
  });

  it("Entra: GUID-scoped endpoints and the xms_edov verified-flag mapping", () => {
    const config = entraOidcConfig("11111111-1111-4111-8111-111111111111", "cid", "cs");
    expect(config.issuer).toBe(
      "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0",
    );
    expect(config.tokenEndpoint).toBe(
      "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/oauth2/v2.0/token",
    );
    expect(config.jwksEndpoint).toBe(
      "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/discovery/v2.0/keys",
    );
    expect("userInfoEndpoint" in config).toBe(false);
    expect(config.scopes).toEqual(["openid", "email", "profile"]);
    expect(config.mapping.emailVerified).toBe("xms_edov");
    expect(config.mapping.image).toBeUndefined();
  });
});

describe("parseStaffSamlIdpMetadata", () => {
  it("extracts entityID, the HTTP-Redirect endpoint, and the signing certificate", () => {
    const parsed = parseStaffSamlIdpMetadata(SAMPLE_IDP_METADATA);
    expect(parsed).toEqual({
      ok: true,
      entityId: "https://idp.example/metadata",
      entryPoint: "https://idp.example/sso/redirect",
      certificate: SAMPLE_CERT_B64,
    });
  });

  it("accepts PEM-framed and whitespace-wrapped certificates, normalized to bare base64", () => {
    const framed = SAMPLE_IDP_METADATA.replace(
      SAMPLE_CERT_B64,
      `\n-----BEGIN CERTIFICATE-----\n${SAMPLE_CERT_B64}\n-----END CERTIFICATE-----\n`,
    );
    const parsed = parseStaffSamlIdpMetadata(framed);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.certificate).toBe(SAMPLE_CERT_B64);
  });

  it("refuses garbage, empty input, and metadata without a Redirect sign-on endpoint", () => {
    expect(parseStaffSamlIdpMetadata("")).toEqual({ ok: false, reason: "invalid_metadata" });
    expect(parseStaffSamlIdpMetadata("not xml at all")).toEqual({
      ok: false,
      reason: "invalid_metadata",
    });
    const postOnly = SAMPLE_IDP_METADATA.replace("HTTP-Redirect", "HTTP-POST");
    expect(parseStaffSamlIdpMetadata(postOnly)).toEqual({ ok: false, reason: "invalid_metadata" });
  });

  it("refuses metadata whose signing certificate is absent", () => {
    const certless = SAMPLE_IDP_METADATA.replace(/<md:KeyDescriptor[\s\S]*?KeyDescriptor>/, "");
    expect(parseStaffSamlIdpMetadata(certless)).toEqual({
      ok: false,
      reason: "metadata_missing_certificate",
    });
  });

  it("refuses oversized documents before parsing (the plugin's register-time cap)", () => {
    const oversized = SAMPLE_IDP_METADATA.replace(
      "</md:EntityDescriptor>",
      `<!-- ${"x".repeat(SAML_IDP_METADATA_MAX_BYTES)} --></md:EntityDescriptor>`,
    );
    expect(parseStaffSamlIdpMetadata(oversized)).toEqual({
      ok: false,
      reason: "invalid_metadata",
    });
  });
});

describe("buildStaffSamlConfig", () => {
  it("persists the plugin's shape: full IdP metadata, pinned SP entityID, NO callbackUrl", () => {
    const parsed = parseStaffSamlIdpMetadata(SAMPLE_IDP_METADATA);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const config: Record<string, unknown> = JSON.parse(
      buildStaffSamlConfig({
        metadataXml: SAMPLE_IDP_METADATA,
        parsed,
        spEntityId: "http://localhost/api/org-auth/sso/saml2/sp/metadata?providerId=saml-1",
      }),
    );
    expect(config.issuer).toBe("https://idp.example/metadata");
    expect(config.entryPoint).toBe("https://idp.example/sso/redirect");
    expect(config.cert).toBe(SAMPLE_CERT_B64);
    expect(config.idpMetadata).toEqual({ metadata: SAMPLE_IDP_METADATA.trim() });
    expect(config.spMetadata).toEqual({
      entityID: "http://localhost/api/org-auth/sso/saml2/sp/metadata?providerId=saml-1",
    });
    expect(config.wantAssertionsSigned).toBe(true);
    expect(config.identifierFormat).toBe("urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress");
    // Pinless posture: every consumer must fall back to the
    // request-derived ACS — a stored callbackUrl would freeze one origin.
    expect("callbackUrl" in config).toBe(false);
  });
});
