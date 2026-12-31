import { getDb, getMaterialPrivacySummaryForPerson, listImportSources } from "@matchwire/db";
import { isMaterialDisclosureSourceKind } from "@matchwire/schema";
import type { MaterialPrivacyRowView } from "./components/settings/materials-privacy-section";
import { type MaterialStorageDeps, materialFileFacets } from "./import-tray.server";

/**
 * Show the configured policy alongside the number of organizations with recorded access.
 * Derive preview availability from file state so the privacy page agrees with the
 * material shelf.
 */
export async function loadMaterialPrivacy(
  personId: string,
  deps: MaterialStorageDeps = {},
): Promise<{ summary: MaterialPrivacyRowView[] }> {
  const summary = await getMaterialPrivacySummaryForPerson(getDb(), personId);
  if (summary === null || summary.length === 0) return { summary: [] };
  // The tray rows carry the storage coordinates the summary read omits;
  // a summary row whose tray row vanished between the two reads draws the
  // no-file face (label only), never a broken link.
  const sourcesById = new Map(
    (await listImportSources(getDb(), personId)).map((row) => [row.id, row]),
  );
  return {
    summary: await Promise.all(
      summary.map(async (entry) => {
        const source = sourcesById.get(entry.materialId);
        const facets =
          source === undefined
            ? { thumbnailUrl: null, hasFile: false }
            : await materialFileFacets(source, deps);
        return {
          materialId: entry.materialId,
          label: entry.label,
          kind:
            source !== undefined && isMaterialDisclosureSourceKind(source.kind)
              ? source.kind
              : "file_document",
          policy: entry.policy,
          openOrganizationCount: entry.openOrganizationCount,
          openOrganizations: entry.openOrganizations,
          thumbnailUrl: facets.thumbnailUrl,
          hasFile: facets.hasFile,
        };
      }),
    ),
  };
}
