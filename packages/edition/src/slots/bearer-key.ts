import { getExtension, hasExtension } from "../registry";
import { declareExtensionSlot, type ExtensionSlot, isRecord } from "./slot";

/**
 * The one question the core asks of a presented `Authorization: Bearer`
 * secret before it consults its own OAuth access-token stores: is this one of
 * the module's keys, and whom does it speak for? The core asks and reads the
 * answer; the key store itself — its table, its hashing, its issuance and
 * revocation — is the loaded module's to hold (docs/decisions/0037).
 * Community registers nothing and every Bearer secret falls through to OAuth.
 */
export interface BearerKeyQuestion {
  /** The secret exactly as presented, never logged by the core. */
  readonly secret: string;
}

/**
 * What a live key resolves to: the caller's organization (a key is always an
 * employer-face credential, ADR-0170 — the reader adds the realm and the
 * identity kind as constants), the opaque subject token the caller acts under,
 * the granted scopes verbatim (`["*"]` = everything; `[]` = nothing), the
 * bound person or `null` for an unbound service key, and the key row's id for
 * the writes that attribute themselves to the credential (ADR-0080).
 */
export interface BearerKeyResolution {
  readonly organizationId: string;
  readonly subjectToken: string;
  readonly scopes: readonly string[];
  readonly personId: string | null;
  readonly credentialId: string;
}

/**
 * The second question, asked by the external-publication choke point
 * (ADR-0082) when the trusted reference it was handed names a key: may this
 * key, as it stands NOW, publish for this person in this organization? The
 * reference's ids and the person's subject token travel; the key's row —
 * its scopes, its revocation, its binding, its expiry — is the module's to
 * read. The core asks from inside the transaction in which it has already
 * locked the person and the seat it is asked about, and hands that
 * transaction over as `db`: the module reads the key's row through it and
 * takes no other connection (docs/decisions/0265). The core takes no lock on
 * the key's row, which is the one residue of the move (a revocation that
 * commits between this answer and the core's write goes unseen, milliseconds
 * wide).
 */
export interface BearerKeyPublicationQuestion {
  readonly credentialId: string;
  readonly organizationId: string;
  readonly personId: string;
  readonly subjectToken: string;
  /**
   * The core's open transaction — `@matchwire/db`'s handle, typed `unknown`
   * because this package cannot name it. Always present: this question is
   * asked nowhere else.
   */
  readonly db: unknown;
}

/**
 * The answer to the second question when the key may publish: the person
 * the writes are viewed as — the key's bound person, or `null` for an
 * unbound service key, which publishes with no person in view. `null` in
 * place of the whole answer is the refusal.
 */
export interface BearerKeyPublicationAuthority {
  readonly viewerPersonId: string | null;
}

/**
 * What a loaded module registers. Function PROPERTIES on purpose (the hooks'
 * and the gates' reason): a method signature is checked bivariantly, which
 * would let an implementation that needs more than the question register
 * without a type error. `resolve`'s `null` is "not one of my keys, or no
 * longer live" — unknown, revoked and expired deliberately indistinguishable,
 * so the boundary is never an existence oracle; `confirmPublicationAuthority`'s
 * `null` is "this key may not publish for this person here", for any reason.
 */
export interface BearerKeyExtension {
  readonly resolve: (question: BearerKeyQuestion) => Promise<BearerKeyResolution | null>;
  readonly confirmPublicationAuthority: (
    question: BearerKeyPublicationQuestion,
  ) => Promise<BearerKeyPublicationAuthority | null>;
}

/**
 * Bearer key slot. Unregistered (community): no secret is a key — the reader
 * below answers `null` without consulting anything, and the OAuth stores the
 * core keeps are the only way in. Registered: the module's answer is handed
 * back after a shape check, because the answer feeds authentication: an
 * answer that is neither `null` nor a {@link BearerKeyResolution} is a
 * {@link BearerKeyAnswerError}, which every entrance answers as its
 * "authentication unavailable" (503), never as a resolved caller and never
 * as silence.
 */
export const bearerKeyExtensionSlot: ExtensionSlot<BearerKeyExtension> =
  declareExtensionSlot("bearer-key");

/** A registered module answered a key question with something that is not an answer. */
export class BearerKeyAnswerError extends Error {
  override readonly name = "BearerKeyAnswerError";
  constructor(question: "resolve" | "confirmPublicationAuthority", detail: string) {
    super(
      question === "resolve"
        ? `Extension slot "${bearerKeyExtensionSlot.id}" answered with neither null nor a ` +
            `key resolution (${detail}) — the caller is not authenticated, and the entrance ` +
            "answers that authentication is unavailable."
        : `Extension slot "${bearerKeyExtensionSlot.id}" answered the publication question ` +
            `with neither null nor { viewerPersonId } (${detail}) — the write is refused.`,
    );
  }
}

const RESOLUTION_KEYS = ["credentialId", "organizationId", "personId", "scopes", "subjectToken"];

/**
 * The resolution exactly as the type says, or the detail of how it is not —
 * the key set by identity (an extra member would ride into every tool's
 * context unread), every string non-empty, every scope a string.
 */
function resolutionFault(answer: unknown): string | null {
  if (!isRecord(answer)) return `got ${answer === undefined ? "undefined" : typeof answer}`;
  const keys = Object.keys(answer).sort();
  if (keys.join(",") !== RESOLUTION_KEYS.join(",")) return `keys ${JSON.stringify(keys)}`;
  for (const field of ["organizationId", "subjectToken", "credentialId"] as const) {
    if (typeof answer[field] !== "string" || answer[field] === "")
      return `${field} is not a string`;
  }
  if (answer.personId !== null && typeof answer.personId !== "string")
    return "personId is neither a string nor null";
  if (!Array.isArray(answer.scopes) || answer.scopes.some((scope) => typeof scope !== "string"))
    return "scopes is not an array of strings";
  return null;
}

/**
 * Ask the one question. Community answers `null`; a registered module
 * answers, and its answer is checked against the shape before it is handed
 * back — a module that throws rejects the reader too, with what it threw.
 */
export async function resolveBearerKey(secret: string): Promise<BearerKeyResolution | null> {
  if (!hasExtension(bearerKeyExtensionSlot)) return null;
  const answer: unknown = await getExtension(bearerKeyExtensionSlot).resolve({ secret });
  if (answer === null) return null;
  const fault = resolutionFault(answer);
  if (fault !== null) throw new BearerKeyAnswerError("resolve", fault);
  return answer as BearerKeyResolution;
}

/**
 * Ask the second question. Community answers `null` — it holds no key, so no
 * key may publish; a registered module answers, and its answer is checked
 * against the shape before it is handed back: exactly `{ viewerPersonId }`,
 * a string or `null`.
 */
export async function confirmBearerKeyPublicationAuthority(
  question: BearerKeyPublicationQuestion,
): Promise<BearerKeyPublicationAuthority | null> {
  if (!hasExtension(bearerKeyExtensionSlot)) return null;
  const answer: unknown =
    await getExtension(bearerKeyExtensionSlot).confirmPublicationAuthority(question);
  if (answer === null) return null;
  if (!isRecord(answer)) {
    throw new BearerKeyAnswerError(
      "confirmPublicationAuthority",
      `got ${answer === undefined ? "undefined" : typeof answer}`,
    );
  }
  const keys = Object.keys(answer);
  if (keys.join(",") !== "viewerPersonId") {
    throw new BearerKeyAnswerError("confirmPublicationAuthority", `keys ${JSON.stringify(keys)}`);
  }
  if (answer.viewerPersonId !== null && typeof answer.viewerPersonId !== "string") {
    throw new BearerKeyAnswerError(
      "confirmPublicationAuthority",
      "viewerPersonId is neither a string nor null",
    );
  }
  return answer as unknown as BearerKeyPublicationAuthority;
}
