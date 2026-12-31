import {
  type AnyDb,
  organizationImportSources,
  persons,
  profileImportSources,
} from "@matchwire/db";
import { JOB_PRIORITY, UUID_PATTERN } from "@matchwire/schema";
import {
  deleteFile,
  isStorageConfigured,
  listFiles,
  STORED_FILE_COLUMNS,
  type StoredFile,
  type StoredFileColumn,
  type StoredFileList,
} from "@matchwire/storage";
import { inArray } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/**
 * The nightly removal of the stored files that nothing names any more.
 *
 * A person's photo and imported documents and a company's documents are objects
 * under `avatars/` and `imports/`, and the columns of `STORED_FILE_COLUMNS`
 * (`@matchwire/storage`) name them. The writers delete a replaced or removed
 * object at once, but that delete can fail, a process can die between the
 * upload and the row, and a deleted job draft takes its rows without their
 * files. This run deletes what is left.
 *
 * Why a file in use is safe: an upload never reuses a key (`uploadFile` adds a
 * random suffix), and only the request or job that uploaded an object writes
 * its key to a row, right after the upload. A key that no column holds 24
 * hours later is therefore never named again. The store is listed before the
 * database is read, so a key that a save names in between is seen as named.
 *
 * A file that only an unread column names is deleted a day after its upload.
 * Declare a new column in `STORED_FILE_COLUMNS`: this module then does not
 * compile until {@link namingColumns} reads it, `uploadFile` takes no column
 * outside that list, and `stored-file-columns.test.ts` fails on a new column
 * whose name suggests a file.
 */

/** The Graphile task identifier (crontab + task list). */
export const STORED_FILE_SWEEP_TASK = "storage:sweep_unnamed_files";

/**
 * Daily at 15:45 UTC = 00:45 JST — deep-night JST (ADR-0198 maintenance class),
 * after the OAuth token purge and before the nightly window opens with
 * `agent:candidate_scan` at 16:00 UTC. UTC value, JST intent.
 */
export const STORED_FILE_SWEEP_SCHEDULE = "45 15 * * *";
export const STORED_FILE_SWEEP_CRON = `${STORED_FILE_SWEEP_SCHEDULE} ${STORED_FILE_SWEEP_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** A file this old or younger may belong to an upload whose row is not written yet. */
const GRACE_MS = 24 * 60 * 60 * 1000;

/** Keys per IN clause. */
const KEY_QUERY_CHUNK = 500;

/** Where the run reads each declared column. */
const namingColumns = (): Record<StoredFileColumn, PgColumn> => ({
  "persons.avatar_ref": persons.avatarRef,
  "persons.avatar_display_ref": persons.avatarDisplayRef,
  "profile_import_sources.ref": profileImportSources.ref,
  "profile_import_sources.thumbnail_ref": profileImportSources.thumbnailRef,
  "organization_import_sources.ref": organizationImportSources.ref,
});

/**
 * Whether a key has a shape that only an uploaded or rendered file has:
 *
 * - `avatars/<person>/<name>`
 * - `imports/<person>/<name>` and `imports/<person>/thumbnails/<name>`
 * - `imports/<organization>/<person>/<name>` and
 *   `imports/<organization>/<person>/thumbnails/<name>`, which the import tray
 *   wrote before a person stopped belonging to one organization. The stored
 *   objects kept those keys.
 * - `imports/org/<organization>/<name>`, a company's document
 *
 * Every other key is kept.
 */
export function isSweptFileKey(key: string): boolean {
  const [root, ...folders] = key.split("/");
  const name = folders.pop();
  if (name === undefined || name === "") return false;
  if (root === "imports" && folders[0] === "org") {
    return folders.length === 2 && UUID_PATTERN.test(folders[1] ?? "");
  }
  if (root === "imports" && folders.at(-1) === "thumbnails") folders.pop();
  const mostOwners = root === "imports" ? 2 : root === "avatars" ? 1 : 0;
  return (
    folders.length >= 1 &&
    folders.length <= mostOwners &&
    folders.every((folder) => UUID_PATTERN.test(folder))
  );
}

/** Stored more than 24 hours before `now`; a file without a readable time is not. */
function isPastGrace(file: StoredFile, now: Date): boolean {
  return file.lastModified !== undefined && now.getTime() - file.lastModified.getTime() > GRACE_MS;
}

/** What the run reads from the database. */
export interface StoredFileRows {
  /** Whether `persons` holds a row at all. */
  hasPersons: () => Promise<boolean>;
  /** Those of `keys` that a declared column holds. */
  readNamed: (keys: readonly string[]) => Promise<string[]>;
}

export function storedFileRows(db: AnyDb): StoredFileRows {
  const columns = namingColumns();
  return {
    hasPersons: async () => (await db.select({ id: persons.id }).from(persons).limit(1)).length > 0,
    readNamed: async (keys) => {
      const named: string[] = [];
      for (const name of STORED_FILE_COLUMNS) {
        const column = columns[name];
        const rows = await db
          .select({ key: column })
          .from(column.table)
          .where(inArray(column, keys));
        for (const row of rows) named.push(String(row.key));
      }
      return named;
    },
  };
}

export interface StoredFileSweepDeps {
  /** Where the counts go; a key never does, because it holds an owner's id and a file name. */
  logger: { info: (line: string) => void; warn: (line: string) => void };
  /** The process environment, read for the production gate. */
  env?: Record<string, string | undefined>;
  storageConfigured?: () => boolean;
  list?: (prefix: string) => Promise<StoredFileList>;
  deleteObject?: (key: string) => Promise<void>;
  now?: () => Date;
}

/**
 * One night's run (the task body). A failed list or read throws before anything
 * is deleted. A failed delete is counted and left to the next night, because a
 * job that spent its attempts would wait for a person; only a run whose every
 * delete failed throws.
 *
 * It runs in production mode only, which both images set. Local checkouts share
 * the development stack's one bucket, and one that uses a database of its own
 * would delete the files that another checkout's database names.
 */
export async function runStoredFileSweep(
  rows: StoredFileRows,
  deps: StoredFileSweepDeps,
): Promise<void> {
  const { logger, env = process.env } = deps;
  if (!(deps.storageConfigured ?? isStorageConfigured)()) return;
  if (env.NODE_ENV !== "production") {
    logger.info(`${STORED_FILE_SWEEP_TASK} skipped: NODE_ENV is not production`);
    return;
  }
  const list = deps.list ?? listFiles;
  const now = (deps.now ?? (() => new Date()))();
  const files = [...(await list("imports/")).files, ...(await list("avatars/")).files];
  // A database with no person in it is the wrong database: it names no file at all.
  if (!(await rows.hasPersons())) {
    logger.warn(`${STORED_FILE_SWEEP_TASK} deleted nothing: persons holds no row`);
    return;
  }
  const settled = files
    .filter((file) => isSweptFileKey(file.key) && isPastGrace(file, now))
    .map((file) => file.key);
  // Read every group before the first delete: a read that fails deletes nothing.
  const named = new Set<string>();
  for (let start = 0; start < settled.length; start += KEY_QUERY_CHUNK) {
    const group = settled.slice(start, start + KEY_QUERY_CHUNK);
    for (const key of await rows.readNamed(group)) named.add(key);
  }
  const unnamed = settled.filter((key) => !named.has(key));

  const deleteObject = deps.deleteObject ?? deleteFile;
  let failed = 0;
  for (const key of unnamed) {
    try {
      await deleteObject(key);
    } catch {
      failed += 1;
    }
  }
  if (unnamed.length === 0) return;
  const counts = `listed=${files.length} deleted=${unnamed.length - failed} failed=${failed}`;
  if (failed === unnamed.length) {
    throw new Error(`${STORED_FILE_SWEEP_TASK} every delete failed: ${counts}`);
  }
  const line = `${STORED_FILE_SWEEP_TASK} ${counts}`;
  if (failed > 0) logger.warn(line);
  else logger.info(line);
}
