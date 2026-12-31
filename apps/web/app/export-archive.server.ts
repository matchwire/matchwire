import { Readable } from "node:stream";
import { getDb, listImportSources } from "@matchwire/db";
import { getFileBytes, isStorageConfigured } from "@matchwire/storage";
import { ZipFile } from "yazl";

/**
 * The candidate's self-export archive (ADR-0159): ONE zip with
 * `resume.json` (the unchanged `/profile/export` JSON Resume projection —
 * the caller hands over the very string that route serves, rendered by
 * `renderProfileExport`, so the two stay byte-identical), the candidate-held originals
 * under `materials/` (stored files read back by key; pasted texts from
 * their in-row body), and `manifest.json` carrying an `importSources`
 * inventory (label, kind, import date, and the coordinate for URL rows).
 * Inventory does not imply employer disclosure. Thumbnails and
 * drafts stay out — they are derivations, not the person's documents. A
 * storage-less install exports resume + manifest + pasted texts only (the
 * shelf's own degradation). Entries are STORED, not deflated: the originals are mostly
 * already-compressed formats (PDF/PNG), storing keeps the stream cheap, and
 * a byte-transparent archive is verifiable without an unzip dependency.
 * The writer is yazl — years-stable with one tiny dependency (archiver v8
 * was rejected: its optional bare-* runtime chain churns daily and trips
 * the minimum-release-age supply-chain policy on lockfile rebuilds).
 */

/** Storage seams for tests; production uses the real client. */
export interface ExportArchiveDeps {
  storageConfigured?: () => boolean;
  getBytes?: typeof getFileBytes;
}

/** Zip-safe entry name: no path separators or control bytes; id fallback + dedupe. */
function safeEntryName(label: string, fallback: string, used: Set<string>): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control bytes are exactly what a zip entry name must not carry.
  const base = label.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "_").trim() || fallback;
  let name = base;
  let n = 2;
  while (used.has(name)) {
    name = `${n}-${base}`;
    n += 1;
  }
  used.add(name);
  return name;
}

export async function buildExportArchive(
  personId: string,
  /** `resumeJson`: the `/profile/export` response body, byte for byte. */
  input: { resumeJson: string },
  deps: ExportArchiveDeps = {},
): Promise<ReadableStream> {
  const storageConfigured = (deps.storageConfigured ?? isStorageConfigured)();
  const getBytes = deps.getBytes ?? getFileBytes;
  const rows = await listImportSources(getDb(), personId);

  const zip = new ZipFile();
  const entryOptions = { compress: false } as const;
  zip.addBuffer(Buffer.from(input.resumeJson), "resume.json", entryOptions);
  zip.addBuffer(
    Buffer.from(
      `${JSON.stringify(
        {
          importSources: rows.map((row) => ({
            label: row.label,
            kind: row.kind,
            importedAt: row.createdAt.toISOString(),
            // Registration-refused URL rows keep an empty ref (no
            // coordinate) — the manifest lists them without a url field.
            ...(row.kind === "url" && row.ref !== "" ? { url: row.ref } : {}),
          })),
        },
        null,
        2,
      )}\n`,
    ),
    "manifest.json",
    entryOptions,
  );
  const used = new Set<string>();
  // Pasted originals carry their body in-row — the self-export
  // guarantee is ref-shape-blind, so they export as text even on
  // storage-less installs.
  for (const row of rows) {
    if (row.kind !== "pasted_text" || row.content === null) continue;
    zip.addBuffer(
      Buffer.from(`${row.content}\n`),
      `materials/${safeEntryName(`${row.label}.txt`, `${row.id}.txt`, used)}`,
      entryOptions,
    );
  }
  if (storageConfigured) {
    for (const row of rows) {
      if (!row.ref.startsWith("imports/")) continue;
      // A storage failure fails the whole export loudly — a silently
      // incomplete archive would defeat the self-export guarantee.
      const bytes = await getBytes(row.ref);
      zip.addBuffer(
        Buffer.from(bytes),
        `materials/${safeEntryName(row.label, row.id, used)}`,
        entryOptions,
      );
    }
  }
  zip.end();
  return Readable.toWeb(zip.outputStream as Readable) as ReadableStream;
}
