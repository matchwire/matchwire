import type { LegalDocumentKind } from "@matchwire/schema";

/**
 * The legal consent face's form contract, shared by the card
 * (client) and the route body (server) — kept out of the `.server` module
 * so the client bundle can carry it.
 */

/**
 * Why a POST did not record: the box left empty (400, an inline field
 * error under the box) or the documents revised while the face was
 * open (409, an error banner over the redrawn rows).
 */
export type LegalRevisionRefusal = "unchecked" | "revised";

/** The name of the hidden field carrying one presented `kind:version` pair. */
export const PRESENTED_FIELD = "presented";

/**
 * The hidden field's value for one presented document. The kind is one of
 * two fixed words, so the first colon always separates it from the opaque
 * version string, whatever that string contains.
 */
export function presentedValue(doc: { kind: LegalDocumentKind; version: string }): string {
  return `${doc.kind}:${doc.version}`;
}
