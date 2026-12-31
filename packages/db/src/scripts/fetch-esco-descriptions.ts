import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ESCO_COLUMNS, ESCO_LABEL_COLUMNS, parseCsv } from "./occupation-data";

/**
 * Append ESCO's English description to the vendored occupations CSV: one
 * `GET /resource/occupation` per concept URI against the
 * public ESCO API, `description.en.literal` into the sixth column. The
 * description is embedding material — the row's document starts with the
 * English name and this text — so a missing one is a refusal, not an empty
 * cell: the file is written only when every occupation has a description.
 *
 * Pure functions (row cells + fetched text → the six-column CSV) sit apart
 * from the fetch seam so the unit tests run on a fake fetch; only `main`
 * touches the network and the file system. Maintainer workflow, never
 * runtime: the runtime reads the committed file through `import-occupations`.
 */

const ESCO_API_BASE = "https://ec.europa.eu/esco/api";
const ESCO_API_VERSION = "v1.2.1";
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Attempts per URI — a transient non-200 or transport error is retried until these run out. */
const DEFAULT_ATTEMPTS = 3;

/** The label columns of one input row, as raw cells (lists stay newline-joined, as in the file). */
export type EscoLabelCells = Record<(typeof ESCO_LABEL_COLUMNS)[number], string>;

/**
 * Read the label cells of the vendored CSV. Accepts the pre-description
 * five-column file and the six-column file alike — an existing description
 * cell is discarded, because a run replaces every description from the API.
 * Any other header is refused.
 */
export function parseLabelCells(text: string): EscoLabelCells[] {
  const rows = parseCsv(text).filter((row) => row.length > 1 || row[0] !== "");
  const header = rows[0];
  const isLabels =
    header !== undefined &&
    header.length === ESCO_LABEL_COLUMNS.length &&
    ESCO_LABEL_COLUMNS.every((col, i) => header[i] === col);
  const isFull =
    header !== undefined &&
    header.length === ESCO_COLUMNS.length &&
    ESCO_COLUMNS.every((col, i) => header[i] === col);
  if (!isLabels && !isFull) {
    throw new Error(
      `unexpected ESCO CSV header — want ${ESCO_LABEL_COLUMNS.join(",")} (optionally + description), got ${header?.join(",")}`,
    );
  }
  return rows.slice(1).map((row, index) => {
    const [conceptUri, iscoGroup, preferredLabel, altLabels, hiddenLabels] = row;
    if (conceptUri === undefined || conceptUri === "") {
      throw new Error(`ESCO CSV row ${index + 2} lacks conceptUri`);
    }
    return {
      conceptUri,
      iscoGroup: iscoGroup ?? "",
      preferredLabel: preferredLabel ?? "",
      altLabels: altLabels ?? "",
      hiddenLabels: hiddenLabels ?? "",
    };
  });
}

/** The API resource for one occupation, English, pinned to the vendored ESCO version. */
export function escoOccupationUrl(uri: string): string {
  const params = new URLSearchParams({ uri, language: "en", selectedVersion: ESCO_API_VERSION });
  return `${ESCO_API_BASE}/resource/occupation?${params.toString()}`;
}

/**
 * `description.en.literal` of one resource payload, trimmed. An absent or
 * empty description is a data fact about that occupation, not a transient
 * failure — it throws, naming the URI, and is never retried.
 */
export function readEnglishDescription(payload: unknown, uri: string): string {
  const literal = (payload as { description?: { en?: { literal?: unknown } } } | null | undefined)
    ?.description?.en?.literal;
  const text = typeof literal === "string" ? literal.trim() : "";
  if (text === "") {
    throw new Error(`ESCO returned no English description for ${uri} — refusing to write the CSV`);
  }
  return text;
}

/** The slice of `fetch` this script uses; the unit tests fake it. */
export type FetchLike = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface FetchEscoDescriptionsOptions {
  fetch: FetchLike;
  concurrency?: number;
  timeoutMs?: number;
  attempts?: number;
  /** Called after every URI settles, with the count so far. */
  onProgress?: (done: number, total: number) => void;
}

export interface FetchEscoDescriptionsResult {
  descriptions: Map<string, string>;
  /** Attempts beyond the first, over every URI. */
  retries: number;
}

/**
 * Fetch every URI's description with a bounded worker pool. A non-200
 * status or a transport error (timeouts included) is retried up to
 * `attempts` times per URI; running out throws with the URI and the last
 * failure. Any other failure stops the whole run — partial output is never
 * returned.
 */
export async function fetchEscoDescriptions(
  uris: readonly string[],
  {
    fetch,
    concurrency = DEFAULT_CONCURRENCY,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    attempts = DEFAULT_ATTEMPTS,
    onProgress,
  }: FetchEscoDescriptionsOptions,
): Promise<FetchEscoDescriptionsResult> {
  const descriptions = new Map<string, string>();
  let retries = 0;
  let next = 0;
  let done = 0;

  const fetchOne = async (uri: string): Promise<string> => {
    let lastFailure: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) retries += 1;
      try {
        const response = await fetch(escoOccupationUrl(uri), {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status !== 200) {
          lastFailure = new Error(`HTTP ${response.status}`);
          continue;
        }
        return readEnglishDescription(await response.json(), uri);
      } catch (error) {
        // `readEnglishDescription`'s refusal is final; everything else is transport.
        if (error instanceof Error && error.message.includes("refusing to write")) throw error;
        lastFailure = error;
      }
    }
    throw new Error(
      `ESCO API failed ${attempts} times for ${uri}: ${lastFailure instanceof Error ? lastFailure.message : String(lastFailure)}`,
      { cause: lastFailure },
    );
  };

  const worker = async (): Promise<void> => {
    while (next < uris.length) {
      const uri = uris[next++] as string;
      descriptions.set(uri, await fetchOne(uri));
      done += 1;
      onProgress?.(done, uris.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, uris.length) }, worker));
  return { descriptions, retries };
}

/** RFC 4180 cell: quoted only when a comma, quote or line break demands it (the vendored file's convention). */
export function formatCsvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * The six-column CSV: header, then every row's label cells plus its
 * description, LF-terminated. Every row must have a description — a missing
 * one throws, so a partial fetch can never reach the file.
 */
export function renderEscoCsv(
  rows: readonly EscoLabelCells[],
  descriptions: ReadonlyMap<string, string>,
): string {
  const lines = [ESCO_COLUMNS.join(",")];
  for (const row of rows) {
    const description = descriptions.get(row.conceptUri);
    if (description === undefined || description.trim() === "") {
      throw new Error(`no description for ${row.conceptUri} — refusing to write the CSV`);
    }
    lines.push(
      [
        row.conceptUri,
        row.iscoGroup,
        row.preferredLabel,
        row.altLabels,
        row.hiddenLabels,
        description,
      ]
        .map(formatCsvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

const DATA_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../data");

const USAGE =
  "usage: pnpm --filter @matchwire/db fetch-esco-descriptions " +
  "[--csv <path to occupations_en.csv>] [--concurrency 8] [--attempts 3] [--timeout-ms 30000]\n" +
  "Rewrites the CSV in place with the description column; exits 1 without writing when any occupation lacks one.";

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  let values: { csv?: string; concurrency?: string; attempts?: string; "timeout-ms"?: string };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        csv: { type: "string" },
        concurrency: { type: "string" },
        attempts: { type: "string" },
        "timeout-ms": { type: "string" },
      },
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const csvPath = values.csv ?? resolve(DATA_DIR, "esco/occupations_en.csv");
  const rows = parseLabelCells(readFileSync(csvPath, "utf8"));
  const startedAt = Date.now();
  let lastLogged = 0;
  const { descriptions, retries } = await fetchEscoDescriptions(
    rows.map((row) => row.conceptUri),
    {
      fetch: (url, init) => globalThis.fetch(url, init),
      concurrency: Number(values.concurrency ?? DEFAULT_CONCURRENCY),
      attempts: Number(values.attempts ?? DEFAULT_ATTEMPTS),
      timeoutMs: Number(values["timeout-ms"] ?? DEFAULT_TIMEOUT_MS),
      onProgress: (done, total) => {
        if (done - lastLogged >= 250 || done === total) {
          lastLogged = done;
          console.error(`  ${done}/${total} (${Math.round((Date.now() - startedAt) / 1000)}s)`);
        }
      },
    },
  );
  writeFileSync(csvPath, renderEscoCsv(rows, descriptions));
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  console.log(
    `fetched ${descriptions.size} descriptions in ${seconds}s (${retries} retries) → ${csvPath}`,
  );
}

// Guard `main` behind the entrypoint check so the unit tests can import the
// pure functions without touching the network or the file.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
