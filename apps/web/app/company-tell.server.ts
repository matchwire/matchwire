import { randomUUID } from "node:crypto";
import {
  countJobBriefsBehindOrgDefaults,
  getDb,
  getOrgBriefDefaults,
  OrgBriefDefaultsProhibitedError,
  OrgBriefDefaultsRefusedError,
  saveOrgBriefDefaults,
} from "@matchwire/db";
import type {
  DisclosureContext,
  OrgBriefDefaultCategory,
  OrgBriefDefaultRow,
  OrgBriefDefaultsDoc,
  OrgBriefDefaultsLintViolation,
} from "@matchwire/schema";

/**
 * Server-side data access for `/company/tell` (the org-wide brief defaults
 * editor): the route's loader/action call the org-defaults choke
 * pair through these helpers. Every mutation is one intent-sized patch the
 * choke applies to the document it reads UNDER its write lock, so a save
 * that landed a moment earlier is what the patch builds on — never written
 * over by a document read before it. The client never posts the full
 * document and row ids are minted HERE (server-side), never accepted from
 * the form. The ADR-0146 refusal
 * surfaces as a typed result (`prohibited` + violations) so the route can
 * render the stable template; the version stays choke-owned (real change
 * only). A row edit or delete carries the version the page read as
 * `expectedVersion` (the `/company` posture, D-229): a stale tab is
 * refused with `conflict` and zero writes instead of replacing or removing a
 * sentence it never saw. The version alone does not hold an edit back for
 * long — the page reads again after any save of its own — so an edit also
 * sends the text it began on, and a row that reads otherwise by now is the
 * same `conflict` (D-432). A row add carries no version — an append takes
 * nothing away, and refusing it would cost the typed text.
 */

export interface OrgDefaultsDocState {
  /** 0 = the organization never saved defaults (the empty document). */
  version: number;
  doc: OrgBriefDefaultsDoc;
}

export async function loadOrgDefaultsDoc(context: DisclosureContext): Promise<OrgDefaultsDocState> {
  const current = await getOrgBriefDefaults(getDb(), context);
  if (current === null) return { version: 0, doc: { rows: [] } };
  return { version: current.version, doc: current.doc };
}

export type OrgDefaultsMutationResult =
  | {
      ok: true;
      /** Briefs now pinned behind the current version — the save banner's forecast. */
      behindCount: number;
    }
  /** Zod refusal (over-length, empty text, …) — reject = no write. */
  | { ok: false; error: "invalid" }
  /** The rowId no longer names a row (deleted concurrently) — no write. */
  | { ok: false; error: "not_found" }
  /** The ADR-0146 lexicon refusal — typed violations for the stable template. */
  | { ok: false; error: "prohibited"; violations: readonly OrgBriefDefaultsLintViolation[] }
  /** The document's version moved since the page read it — no write. */
  | { ok: false; error: "conflict" };

const CONFLICT = { ok: false, error: "conflict" } as const;

function isZodError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as Error).name === "ZodError";
}

/** Thrown by a patch whose row is not in the document the choke read. */
class RowGone extends Error {}

/** Thrown by an edit whose row no longer reads as the text the edit began on. */
class RowMoved extends Error {}

/** A posted break is CRLF and the stored text is trimmed: one reading for the compare. */
const asStored = (text: string): string => text.replace(/\r\n?/g, "\n").trim();

/**
 * The one runner every intent composes. `expectedVersion` is the version the
 * person's page read; a defined one is compared by the choke under its lock,
 * before the patch runs (`conflict` outranks `not_found`). `undefined` is the
 * add-row leg: the patch applies to whatever the locked read returns.
 */
async function mutate(
  context: DisclosureContext,
  viewerPersonId: string,
  expectedVersion: number | undefined,
  patch: (rows: OrgBriefDefaultRow[]) => OrgBriefDefaultRow[],
): Promise<OrgDefaultsMutationResult> {
  try {
    await saveOrgBriefDefaults(getDb(), context, {
      expectedVersion,
      edit: (current): OrgBriefDefaultsDoc => ({ rows: patch([...current.rows]) }),
    });
  } catch (error) {
    if (error instanceof OrgBriefDefaultsRefusedError || error instanceof RowMoved) return CONFLICT;
    if (error instanceof RowGone) return { ok: false, error: "not_found" };
    if (error instanceof OrgBriefDefaultsProhibitedError) {
      return { ok: false, error: "prohibited", violations: error.violations };
    }
    if (isZodError(error)) return { ok: false, error: "invalid" };
    throw error;
  }
  return {
    ok: true,
    // The forecast counts only briefs the SAVER can see (ADR-0149).
    behindCount: await countJobBriefsBehindOrgDefaults(getDb(), context, {
      personId: viewerPersonId,
    }),
  };
}

/** Append one principle to its category — the id is minted here, never client-supplied. */
export async function addOrgDefaultRow(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { category: OrgBriefDefaultCategory; text: string },
): Promise<OrgDefaultsMutationResult> {
  const row = { id: randomUUID(), category: input.category, text: input.text };
  return await mutate(context, viewerPersonId, undefined, (rows) => {
    rows.push(row);
    return rows;
  });
}

/**
 * Rewrite one row's text in place — the id (the override/state key) survives
 * the edit; a moved version refuses before the row lookup (`conflict`
 * outranks `not_found`). `openedText` is the row's text when the edit began:
 * when the row reads otherwise by now, the edit would replace a sentence its
 * writer never saw, and it is the same `conflict` with nothing written. A
 * send without it is judged by the version alone.
 */
export async function updateOrgDefaultRow(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { rowId: string; text: string; expectedVersion: number; openedText?: string },
): Promise<OrgDefaultsMutationResult> {
  return await mutate(context, viewerPersonId, input.expectedVersion, (rows) => {
    const index = rows.findIndex((row) => row.id === input.rowId);
    const row = rows[index];
    if (row === undefined) throw new RowGone();
    if (input.openedText !== undefined && asStored(row.text) !== asStored(input.openedText)) {
      throw new RowMoved();
    }
    rows[index] = { ...row, text: input.text };
    return rows;
  });
}

/** Remove one row. Jobs overriding it keep their deviation until their own adopt prunes it. */
export async function deleteOrgDefaultRow(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { rowId: string; expectedVersion: number },
): Promise<OrgDefaultsMutationResult> {
  return await mutate(context, viewerPersonId, input.expectedVersion, (rows) => {
    const index = rows.findIndex((row) => row.id === input.rowId);
    if (index === -1) throw new RowGone();
    rows.splice(index, 1);
    return rows;
  });
}
