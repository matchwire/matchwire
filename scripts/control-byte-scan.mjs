// Control-byte guard for tracked text.
//
// Four shipped sources joined composite keys with a LITERAL NUL byte, and the
// defect survived because whether a scan SEES such a file depends on the
// instrument, not on the file: `git grep -n` printed
// `Binary file … matches` (exit 0, zero parseable lines) for the one file whose
// first NUL sat inside git's 8000-byte sniff window, and printed ordinary
// `path:line:text` for the three whose first NUL sat past it. Plain `grep`
// (ugrep here) returned nothing and exit 1 for all four, and everything with
// `-a`. The issue's own census found two of the four for exactly this reason —
// the instrument did not hide those two, it passed them through.
//
// So this guard reads BYTES. `git ls-files` defines the population and
// `readFileSync` defines the evidence; no grep, no `rg`, no `git grep`, and
// therefore no sniff window anywhere in the judgement.
//
// Two deliberate non-features:
//
//   * NO extension ALLOW-list. The issue proposed scanning `.mjs`/`.ts`/`.tsx`/
//     `.js`, which is fail-OPEN — it reproduces the instrument hole in a new
//     shape, and `.mts` is already outside it. The only list here is an
//     EXCLUSION list of extensions whose bytes are legitimately binary;
//     everything else is read, extensionless files included. A new binary asset
//     type turns this red and demands a visible edit.
//   * NO self-exclusion. The companion test is itself a tracked file and is
//     swept like any other, which is why it must build its control bytes with
//     escapes rather than write them into its own source. Dropping a file from
//     a walk via `fileURLToPath(import.meta.url)` is the move that puts a hole
//     in a guard's reach; nothing here needs it.
//
// One reach detail worth stating rather than discovering: a tracked SYMLINK is
// judged by what it POINTS AT, not by its own blob (`readFileSync` follows it),
// and the exclusion list applies to the LINK's extension. The single tracked
// symlink today is `GEMINI.md` → `AGENTS.md`, both text, so this changes no
// verdict; it would matter the day a `.md` symlink pointed at a binary.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** `git ls-files -z` record separator, constructed rather than spelled. */
const NUL_SEPARATOR = String.fromCharCode(0);

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The ONLY files exempt from the byte check: assets whose format legitimately
 * contains control bytes. The test asserts every entry still excludes
 * something, because a list entry that excludes nothing is a hole waiting for a
 * file to fall into.
 */
export const BINARY_EXTENSIONS = [".png", ".ico", ".docx", ".pdf"];

/** The three control bytes text is made of. */
const ALLOWED_CONTROL_BYTES = new Set([0x09, 0x0a, 0x0d]);

/**
 * The whole C0 band minus tab/LF/CR, plus DEL. Wider than NUL on purpose:
 * no tracked text file carries any of them (the test asserts it), so banning
 * the band costs no false positive and closes "replace the NUL with `\x1f`" as
 * a non-repair.
 */
export const isControlByte = (byte) =>
  byte === 0x7f || (byte < 0x20 && !ALLOWED_CONTROL_BYTES.has(byte));

/** Every tracked path under `root`, repo-relative. */
export function trackedFiles(root = REPO_ROOT) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ls-files failed in ${root}: ${result.stderr}`);
  }
  // Built with String.fromCharCode, never written as a byte: this file is
  // inside its own scan, and a literal here would make the guard its own first
  // offender.
  return result.stdout.split(NUL_SEPARATOR).filter(Boolean);
}

/**
 * Read every tracked non-binary file under `root` and report the first control
 * byte in each offending file.
 *
 * @returns {{
 *   offenders: {file: string, offset: number, byte: number}[],
 *   swept: string[],
 *   skipped: string[],
 *   bytesRead: number,
 *   sweptByExtension: Map<string, number>,
 *   skippedByExtension: Map<string, number>,
 * }} `swept` ∪ `skipped` is the whole tracked set; the counts and `bytesRead`
 *   exist so the test can pin WHAT was swept by identity rather than assert an
 *   empty offender list, which stays green over an empty walk too.
 */
export function scanControlBytes({ root = REPO_ROOT } = {}) {
  const offenders = [];
  const swept = [];
  const skipped = [];
  const sweptByExtension = new Map();
  const skippedByExtension = new Map();
  let bytesRead = 0;

  for (const file of trackedFiles(root)) {
    const extension = extname(file).toLowerCase();
    if (BINARY_EXTENSIONS.includes(extension)) {
      skipped.push(file);
      skippedByExtension.set(extension, (skippedByExtension.get(extension) ?? 0) + 1);
      continue;
    }
    swept.push(file);
    sweptByExtension.set(extension, (sweptByExtension.get(extension) ?? 0) + 1);
    let bytes;
    try {
      bytes = readFileSync(join(root, file));
    } catch (cause) {
      // Tracked but unreadable — a path deleted without `git rm`, a dangling
      // symlink, a file replaced on disk by a directory. Fail closed, but say
      // which guard is complaining: the bare ENOENT reads as an unrelated crash
      // in a lane whose subject is control bytes.
      throw new Error(
        `control-byte-scan: cannot read tracked file ${file} — the index and the working tree disagree`,
        { cause },
      );
    }
    bytesRead += bytes.length;
    for (let offset = 0; offset < bytes.length; offset++) {
      const byte = bytes[offset];
      if (isControlByte(byte)) {
        offenders.push({ file, offset, byte });
        break; // one report per file; the fix is per-file anyway
      }
    }
  }

  return { offenders, swept, skipped, bytesRead, sweptByExtension, skippedByExtension };
}

/** One offender rendered for a failure message, with the byte in hex. */
export const formatOffender = ({ file, offset, byte }) =>
  `${file}: control byte 0x${byte.toString(16).padStart(2, "0")} at offset ${offset}`;
