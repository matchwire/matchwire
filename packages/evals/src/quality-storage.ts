import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

export const DOCUMENT_BYTES = 8 * 1024 * 1024;
export const STORE_BYTES = 64 * 1024 * 1024;
export const limitsSchema = z
  .object({
    maxDocumentBytes: z.number().int().positive().max(DOCUMENT_BYTES).default(DOCUMENT_BYTES),
    maxStoreBytes: z.number().int().positive().safe().default(STORE_BYTES),
  })
  .default({ maxDocumentBytes: DOCUMENT_BYTES, maxStoreBytes: STORE_BYTES });
export type StorageLimits = z.input<typeof limitsSchema>;
export class CapacityError extends Error {
  constructor() {
    super("storage-capacity-exceeded");
  }
}
export function boundedBytes(value: unknown, maximum = DOCUMENT_BYTES): Buffer {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > maximum) throw new CapacityError();
  return bytes;
}
/** Read a fixed file descriptor and at most max+1 bytes; no symlink or size/read race. */
export function readBytes(path: string, maximum = DOCUMENT_BYTES): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not-a-document");
    if (stat.size > maximum) throw new CapacityError();
    const buffer = Buffer.alloc(Math.min(stat.size + 1, maximum + 1));
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > maximum || size !== stat.size) throw new CapacityError();
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}
export function loadJson(path: string, maximum = DOCUMENT_BYTES): unknown {
  return JSON.parse(readBytes(path, maximum).toString("utf8"));
}
export function saveJson(path: string, value: unknown, maximum = DOCUMENT_BYTES) {
  return saveBytes(path, boundedBytes(value, maximum), maximum);
}
export function saveBytes(path: string, bytes: Buffer, maximum = DOCUMENT_BYTES) {
  if (bytes.length > maximum) throw new CapacityError();
  mkdirSync(dirname(path), { recursive: true });
  const temporary = mkdtempSync(join(dirname(path), ".quality-save-"));
  try {
    const staging = join(temporary, "result.json");
    writeFileSync(staging, bytes, { mode: 0o600 });
    renameSync(staging, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
/** Includes unknown files and abandoned staging; including interrupted writes. */
export function reserveStore(
  directory: string,
  replacement: string,
  bytes: number,
  maximum: number,
) {
  let total = bytes;
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const file = join(path, name);
      if (file === replacement) continue;
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error("foreign-store-entry");
      if (stat.isDirectory()) walk(file);
      else total += stat.size;
      if (total > maximum) throw new CapacityError();
    }
  };
  walk(directory);
  if (total > maximum) throw new CapacityError();
  return total;
}
