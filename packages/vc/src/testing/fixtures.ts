import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import type { FetchLike } from "../fetch";

/**
 * In-memory fixture issuers for `@matchwire/vc/testing`:
 * real keys, really signed credentials, served through the injected
 * {@link FetchLike} seam — no network, no static fixture files, and sibling
 * packages (`@matchwire/db`, `@matchwire/jobs`) never need jose themselves.
 */

export type FixtureAlg = "ES256" | "EdDSA";

export interface SignCredentialOptions {
  /** Credential type: `vct` (SD-JWT VC) / the specific `vc.type` entry (VC-JWT). */
  credentialType?: string;
  /** Subject claims. SD-JWT VC turns them into selectively disclosable disclosures. */
  claims?: Record<string, unknown>;
  /** Validity window (seconds since epoch). */
  nbf?: number;
  exp?: number;
  /** Attach a BitstringStatusListEntry pointing at `url`/`index`. */
  status?: { url: string; index: number; purpose: "revocation" | "suspension" };
}

export interface PublishStatusListOptions {
  purpose: "revocation" | "suspension";
  /** Bit indices set to 1. */
  setBits?: readonly number[];
  /** List size in bits (spec minimum is 131 072; tests keep it small). */
  size?: number;
}

export interface FixtureIssuer {
  issuerRef: string;
  alg: FixtureAlg;
  jwk: JWK;
  /** Serves every published route; 404 otherwise. */
  fetcher: FetchLike;
  /** Every URL the engine fetched — the no-network-call assertions read this. */
  requests: string[];
  signSdJwtVc(options?: SignCredentialOptions): Promise<string>;
  signVcJwt(options?: SignCredentialOptions): Promise<string>;
  /** Publish a signed Bitstring Status List credential at `url`. */
  publishStatusList(url: string, options: PublishStatusListOptions): Promise<void>;
  /** Publish an arbitrary body (e.g. a status list signed by a STRANGER). A stream serves once. */
  publishRaw(url: string, body: string | ReadableStream<Uint8Array>): void;
  /** Remove a route — simulates an unreachable endpoint. */
  unpublish(url: string): void;
}

const UNSTOPPED_READ_BYTES = 64 * 1024 * 1024;

/**
 * A body of spaces with no end and no declared length, for the callers that cap
 * what they read. A read that nobody stops fails at 64 MiB.
 */
export function unendingBody(): { body: ReadableStream<Uint8Array>; isCancelled: () => boolean } {
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  let served = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      served += chunk.byteLength;
      if (served > UNSTOPPED_READ_BYTES) controller.error(new Error("the read was never stopped"));
      else controller.enqueue(chunk.slice());
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, isCancelled: () => cancelled };
}

/**
 * gzip+base64url (multibase `u`) Bitstring Status List encodedList with the
 * given bits set — MSB-first within each byte, per the W3C spec. Exported
 * for the decode property tests.
 */
export function encodeStatusList(size: number, setBits: readonly number[]): string {
  const bytes = new Uint8Array(Math.ceil(size / 8));
  for (const index of setBits) {
    if (index < 0 || index >= size) throw new RangeError(`bit ${index} outside size ${size}`);
  }
  for (const index of setBits) {
    const target = Math.floor(index / 8);
    const msbFirstShift = 7 - (index % 8);
    bytes[target] = (bytes[target] as number) | (1 << msbFirstShift);
  }
  return `u${Buffer.from(gzipSync(bytes)).toString("base64url")}`;
}

function statusEntry(status: NonNullable<SignCredentialOptions["status"]>) {
  return {
    id: `${status.url}#${status.index}`,
    type: "BitstringStatusListEntry",
    statusPurpose: status.purpose,
    statusListIndex: String(status.index),
    statusListCredential: status.url,
  };
}

/** One SD-JWT disclosure: base64url(JSON [salt, key, value]) + its sha-256 digest. */
function makeDisclosure(key: string, value: unknown): { raw: string; digest: string } {
  const raw = Buffer.from(
    JSON.stringify([randomBytes(16).toString("base64url"), key, value]),
  ).toString("base64url");
  return { raw, digest: createHash("sha256").update(raw).digest("base64url") };
}

/**
 * Mint one fixture issuer. `kind: "did-web"` serves a DID document at
 * `/.well-known/did.json`; `kind: "https"` serves SD-JWT VC issuer metadata
 * at `/.well-known/jwt-vc-issuer`.
 */
export async function createFixtureIssuer(
  options: { kind?: "did-web" | "https"; alg?: FixtureAlg; host?: string } = {},
): Promise<FixtureIssuer> {
  const kind = options.kind ?? "did-web";
  const alg = options.alg ?? "ES256";
  const host = options.host ?? "issuer.example.com";
  const issuerRef = kind === "did-web" ? `did:web:${host}` : `https://${host}`;

  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "key-1", alg };

  const routes = new Map<string, string | ReadableStream<Uint8Array>>();
  const requests: string[] = [];
  if (kind === "did-web") {
    routes.set(
      `https://${host}/.well-known/did.json`,
      JSON.stringify({
        id: issuerRef,
        verificationMethod: [
          {
            id: `${issuerRef}#key-1`,
            type: "JsonWebKey2020",
            controller: issuerRef,
            publicKeyJwk: jwk,
          },
        ],
        assertionMethod: [`${issuerRef}#key-1`],
      }),
    );
  } else {
    routes.set(
      `https://${host}/.well-known/jwt-vc-issuer`,
      JSON.stringify({ issuer: issuerRef, jwks: { keys: [jwk] } }),
    );
  }

  const fetcher: FetchLike = async (url) => {
    requests.push(url);
    const body = routes.get(url);
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
  };

  async function sign(payload: Record<string, unknown>): Promise<string> {
    return await new SignJWT(payload).setProtectedHeader({ alg, kid: "key-1" }).sign(privateKey);
  }

  return {
    issuerRef,
    alg,
    jwk,
    fetcher,
    requests,

    async signSdJwtVc(signOptions: SignCredentialOptions = {}): Promise<string> {
      const disclosures = Object.entries(
        signOptions.claims ?? { degree: "Bachelor of Engineering" },
      ).map(([key, value]) => makeDisclosure(key, value));
      const payload: Record<string, unknown> = {
        iss: issuerRef,
        vct: signOptions.credentialType ?? "FixtureQualificationCredential",
        _sd_alg: "sha-256",
        _sd: disclosures.map((d) => d.digest),
        ...(signOptions.nbf !== undefined ? { nbf: signOptions.nbf } : {}),
        ...(signOptions.exp !== undefined ? { exp: signOptions.exp } : {}),
        ...(signOptions.status !== undefined
          ? { credentialStatus: statusEntry(signOptions.status) }
          : {}),
      };
      return `${await sign(payload)}~${disclosures.map((d) => d.raw).join("~")}~`;
    },

    async signVcJwt(signOptions: SignCredentialOptions = {}): Promise<string> {
      const payload: Record<string, unknown> = {
        iss: issuerRef,
        ...(signOptions.nbf !== undefined ? { nbf: signOptions.nbf } : {}),
        ...(signOptions.exp !== undefined ? { exp: signOptions.exp } : {}),
        vc: {
          "@context": ["https://www.w3.org/ns/credentials/v2"],
          type: ["VerifiableCredential", signOptions.credentialType ?? "FixtureCredential"],
          issuer: issuerRef,
          credentialSubject: signOptions.claims ?? { degree: "Bachelor of Engineering" },
          ...(signOptions.status !== undefined
            ? { credentialStatus: statusEntry(signOptions.status) }
            : {}),
        },
      };
      return await sign(payload);
    },

    async publishStatusList(url: string, listOptions: PublishStatusListOptions): Promise<void> {
      const encodedList = encodeStatusList(listOptions.size ?? 1024, listOptions.setBits ?? []);
      routes.set(
        url,
        await sign({
          iss: issuerRef,
          vc: {
            "@context": ["https://www.w3.org/ns/credentials/v2"],
            type: ["VerifiableCredential", "BitstringStatusListCredential"],
            issuer: issuerRef,
            credentialSubject: {
              type: "BitstringStatusList",
              statusPurpose: listOptions.purpose,
              encodedList,
            },
          },
        }),
      );
    },

    publishRaw(url: string, body: string | ReadableStream<Uint8Array>): void {
      routes.set(url, body);
    },

    unpublish(url: string): void {
      routes.delete(url);
    },
  };
}
