import {
  isDeliverableMaterial,
  isMaterialDisclosureSourceKind,
  MATERIAL_DISCLOSURE_SOURCE_KINDS,
  type MaterialDisclosureSourceKind,
} from "@matchwire/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { profileImportSources } from "./schema";
import type { Transaction } from "./transaction";

/**
 * The three columns `isDeliverableMaterial` reads, as a projection any
 * sharing read can spread into its select. `content` travels as its first
 * character only: the judgement asks whether a body exists, and one character
 * answers that without carrying a paste's whole text through every read that
 * merely needs to know. The rule itself stays in `@matchwire/schema` — no
 * SQL spelling of it exists to drift from.
 */
export const materialDeliveryColumns = {
  kind: profileImportSources.kind,
  ref: profileImportSources.ref,
  content: sql<string | null>`left(${profileImportSources.content}, 1)`,
};

/** One of the person's rows of a shareable kind, judged for delivery. */
export interface ShareableKindMaterial {
  id: string;
  label: string;
  kind: MaterialDisclosureSourceKind;
  /** `isDeliverableMaterial` — whether the row takes part in sharing. */
  deliverable: boolean;
}

/**
 * The person's rows of a shareable kind, shelf order, each carrying the one
 * delivery judgement. The single read behind every "this person's materials"
 * question on the sharing seam: a caller that decides, opens, counts or lists
 * takes {@link listDeliverableMaterials}; only the person's own record views
 * (the room's state list) keep an undeliverable row, and only where a share
 * already stands on it.
 */
export async function listShareableKindMaterials(
  tx: Transaction,
  personId: string,
): Promise<ShareableKindMaterial[]> {
  const rows = await tx
    .select({
      id: profileImportSources.id,
      label: profileImportSources.label,
      ...materialDeliveryColumns,
    })
    .from(profileImportSources)
    .where(
      and(
        eq(profileImportSources.personId, personId),
        inArray(profileImportSources.kind, MATERIAL_DISCLOSURE_SOURCE_KINDS),
      ),
    )
    .orderBy(profileImportSources.createdAt, profileImportSources.id);
  return rows.flatMap((row) =>
    isMaterialDisclosureSourceKind(row.kind)
      ? [{ id: row.id, label: row.label, kind: row.kind, deliverable: isDeliverableMaterial(row) }]
      : [],
  );
}

/** The person's materials that take part in sharing — shelf order. */
export async function listDeliverableMaterials(
  tx: Transaction,
  personId: string,
): Promise<ShareableKindMaterial[]> {
  return (await listShareableKindMaterials(tx, personId)).filter((row) => row.deliverable);
}
