// Primary diagnosis for a red VRT lane lives in the JOB LOG, not in an
// artifact: the org's artifact store rejects every upload while the monthly
// storage quota is exhausted, and that is exactly when a failing baseline
// needs reviewing. This reporter prints one marker-delimited table —
// `status pixels ratio snapshot` — from the test step itself, so it always
// lands BEFORE the collect/upload steps in the log.
//
// Parsing is deliberately degradation-tolerant: Playwright's failure prose is
// version-coupled, so an unrecognised body falls to `unparsed` instead of
// throwing, and the snapshot name is always recovered from the attachment
// name (which is structural, not prose).
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter";

export const VRT_SUMMARY_BEGIN = "--- VRT DIFF SUMMARY ---";
export const VRT_SUMMARY_END = "--- END VRT DIFF SUMMARY ---";
export const VRT_NON_VISUAL_LINE =
  "no screenshot comparison failed — VRT failed for a non-visual reason (see the errors above)";

type VrtDiffStatus = "diff" | "new" | "size" | "unparsed";

export type VrtDiffEntry = {
  status: VrtDiffStatus;
  /** Differing pixel count, or null when the body carries no count. */
  pixels: number | null;
  /** Playwright's own ratio (2 decimals), or null. */
  ratio: number | null;
  /** Committed baseline file name: `{arg}-{projectName}-{platform}.png`. */
  snapshot: string;
  /** Extra context for `size` (both dimensions); null otherwise. */
  note: string | null;
};

/** Playwright colourises failure headers; parse the plain text. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const stripAnsi = (text: string): string => text.replace(ANSI, "");

// `handleDifferent`/`handleMissing` attach `<relativeOutputPath>-<suffix><ext>`,
// where relativeOutputPath is the sanitised screenshot-assertion argument —
// i.e. the committed name minus the `{projectName}`/`{platform}` segments.
const ATTACHMENT_SUFFIX = /^(?<base>.+)-(?:actual|diff|expected|previous)(?<ext>\.[A-Za-z0-9]+)$/;

const PIXELS = /(\d+) pixels \(ratio ([0-9.]+) of all image pixels\) are different/;
const SIZE = /Expected an image (\d+)px by (\d+)px, received (\d+)px by (\d+)px/;
const MISSING = /A snapshot doesn't exist at (\S+?)[,.]?(?:\s|$)/;
const SCREENSHOT_FAILURE = /comparison failed|of all image pixels|A snapshot doesn't exist at/;

export type AttachmentLike = { name: string; contentType?: string };
export type ErrorLike = { message?: string };

/**
 * Rebuild the committed baseline file name from an attachment name. Mirrors
 * `playwright.vrt.config.ts`'s `snapshotPathTemplate`
 * (`{arg}-{projectName}-{platform}{ext}`) — the contract test pins that.
 */
export function snapshotFromAttachmentName(
  attachmentName: string,
  projectName: string,
  platform: string,
): string | null {
  const parts = splitAttachmentName(attachmentName);
  if (!parts) return null;
  const segments = [parts.base, projectName, platform].filter((segment) => segment.length > 0);
  return `${segments.join("-")}${parts.ext}`;
}

/** `page-brief-actual.png` → `{ base: "page-brief", ext: ".png" }`; null for non-snapshot attachments. */
function splitAttachmentName(attachmentName: string): { base: string; ext: string } | null {
  const match = ATTACHMENT_SUFFIX.exec(attachmentName);
  const base = match?.groups?.base;
  const ext = match?.groups?.ext;
  return base === undefined || ext === undefined ? null : { base, ext };
}

/** Classify one screenshot failure body. Never throws — unknown prose is `unparsed`. */
export function classifyScreenshotFailure(
  message: string,
): Pick<VrtDiffEntry, "status" | "pixels" | "ratio" | "note"> {
  const text = stripAnsi(message);
  if (MISSING.test(text)) return { status: "new", pixels: null, ratio: null, note: null };
  // A dimension mismatch concatenates BOTH bodies (`compareImages` in
  // playwright-core), so keep the pixel count too — otherwise the most-moved
  // shot of a size failure sorts to the bottom of the table.
  const pixels = PIXELS.exec(text);
  const counts = pixels
    ? { pixels: Number(pixels[1]), ratio: Number(pixels[2]) }
    : { pixels: null, ratio: null };
  const size = SIZE.exec(text);
  if (size) {
    return {
      status: "size",
      ...counts,
      note: `expected ${size[1]}x${size[2]}, received ${size[3]}x${size[4]}`,
    };
  }
  if (pixels) return { status: "diff", ...counts, note: null };
  return { status: "unparsed", pixels: null, ratio: null, note: null };
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Pick the error body that belongs to this snapshot, or null when none can be
 * attributed. Both lookups match the FULL name (`base` + extension, or the whole
 * committed file name) — a bare-prefix match would hand `page-org`'s row the
 * body of `page-org-calendar` when one test takes several shots.
 */
function messageForSnapshot(
  base: string,
  ext: string,
  committedName: string | null,
  messages: string[],
): string | null {
  const named = messages.find((message) => message.includes(`Snapshot: ${base}${ext}`));
  if (named) return named;
  const missing = committedName
    ? messages.find((message) =>
        new RegExp(
          `A snapshot doesn't exist at \\S*[/\\\\]${escapeRegExp(committedName)}(?:[,.]|\\s|$)`,
        ).test(message),
      )
    : undefined;
  if (missing) return missing;
  const screenshotish = messages.filter((message) => SCREENSHOT_FAILURE.test(message));
  return screenshotish.length === 1 ? (screenshotish[0] ?? null) : null;
}

/**
 * Turn one failed test result into zero or more table rows. Zero rows means the
 * failure was not a screenshot comparison (R3's non-visual case).
 */
export function collectVrtDiffEntries(input: {
  attachments: readonly AttachmentLike[];
  errors: readonly ErrorLike[];
  projectName: string;
  platform: string;
}): VrtDiffEntry[] {
  const messages = input.errors.map((error) => stripAnsi(error.message ?? ""));
  const seen = new Set<string>();
  const entries: VrtDiffEntry[] = [];
  for (const attachment of input.attachments) {
    const parts = splitAttachmentName(attachment.name);
    if (!parts) continue;
    const { base, ext } = parts;
    if (seen.has(base)) continue;
    seen.add(base);
    const committedName = snapshotFromAttachmentName(
      attachment.name,
      input.projectName,
      input.platform,
    );
    const message = messageForSnapshot(base, ext, committedName, messages);
    const classified = message
      ? classifyScreenshotFailure(message)
      : { status: "unparsed" as const, pixels: null, ratio: null, note: null };
    // The missing-baseline body carries the resolved expected path, which IS
    // the committed name — authoritative over the reconstruction.
    const missingPath = message ? MISSING.exec(message)?.[1] : undefined;
    const resolvedCommittedName =
      classified.status === "new" && missingPath ? basename(missingPath) : null;
    const snapshot = resolvedCommittedName ?? committedName ?? attachment.name;
    entries.push({ ...classified, snapshot });
  }
  return entries;
}

/** pixels desc (unknown last), then snapshot asc — stable across runners. */
function sortVrtDiffEntries(entries: readonly VrtDiffEntry[]): VrtDiffEntry[] {
  return [...entries].sort((a, b) => {
    const left = a.pixels ?? -1;
    const right = b.pixels ?? -1;
    if (left !== right) return right - left;
    return a.snapshot < b.snapshot ? -1 : a.snapshot > b.snapshot ? 1 : 0;
  });
}

type Row = readonly [string, string, string, string];

const HEADERS: Row = ["status", "pixels", "ratio", "snapshot"];

function renderTable(entries: readonly VrtDiffEntry[]): string[] {
  const rows: Row[] = sortVrtDiffEntries(entries).map((entry) => [
    entry.status,
    entry.pixels === null ? "-" : String(entry.pixels),
    entry.ratio === null ? "-" : entry.ratio.toFixed(2),
    entry.note ? `${entry.snapshot}  (${entry.note})` : entry.snapshot,
  ]);
  const width = (column: 0 | 1 | 2 | 3): number =>
    Math.max(HEADERS[column].length, ...rows.map((row) => row[column].length));
  const widths = [width(0), width(1), width(2), width(3)] as const;
  // Only the last column is left un-padded, so a long snapshot name never
  // trails whitespace into the log.
  const line = (cells: Row): string =>
    [
      cells[0].padEnd(widths[0]),
      cells[1].padStart(widths[1]),
      cells[2].padStart(widths[2]),
      cells[3],
    ].join("  ");
  return [line(HEADERS), ...rows.map(line)];
}

/**
 * The whole block, or null when the run had no failures (a green run prints
 * nothing at all).
 */
export function renderVrtDiffSummary(
  entries: readonly VrtDiffEntry[],
  options: { hasFailures: boolean },
): string | null {
  if (!options.hasFailures) return null;
  const body = entries.length === 0 ? [VRT_NON_VISUAL_LINE] : renderTable(entries);
  return [VRT_SUMMARY_BEGIN, ...body, VRT_SUMMARY_END].join("\n");
}

/** Also write a fenced copy to the step summary when a path is available. */
export function writeVrtDiffSummary(
  block: string,
  options: {
    write?: (text: string) => void;
    stepSummaryPath?: string | undefined;
  } = {},
): void {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  write(`${block}\n`);
  const stepSummaryPath =
    "stepSummaryPath" in options ? options.stepSummaryPath : process.env.GITHUB_STEP_SUMMARY;
  if (!stepSummaryPath) return;
  appendFileSync(stepSummaryPath, `\n### VRT diff summary\n\n\`\`\`\n${block}\n\`\`\`\n`, "utf8");
}

class VrtDiffSummaryReporter implements Reporter {
  private readonly entries: VrtDiffEntry[] = [];
  private failedTests = 0;

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === "passed" || result.status === "skipped") return;
    this.failedTests += 1;
    this.entries.push(
      ...collectVrtDiffEntries({
        attachments: result.attachments,
        errors: result.errors,
        projectName: test.parent.project()?.name ?? "",
        platform: process.platform,
      }),
    );
  }

  onEnd(_result: FullResult): void {
    const block = renderVrtDiffSummary(this.entries, { hasFailures: this.failedTests > 0 });
    if (block) writeVrtDiffSummary(block);
  }
}

export default VrtDiffSummaryReporter;
