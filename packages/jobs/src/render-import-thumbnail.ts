import { existsSync } from "node:fs";
import {
  type AnyDb,
  errorLogMessage,
  getImportSourceForProcessing,
  markImportSourceThumbnailFailed,
  markImportSourceThumbnailProcessing,
  markImportSourceThumbnailReady,
} from "@matchwire/db";
import {
  importSourceThumbnailKind,
  type RenderImportThumbnailPayload,
  THUMBNAIL_JPEG_QUALITY,
  THUMBNAIL_MAX_BYTES,
  THUMBNAIL_URL_TIMEOUT_MS,
  THUMBNAIL_WIDTH,
} from "@matchwire/schema";
import {
  deleteFile,
  getFileBytes,
  StorageError,
  type StoredFileColumn,
  uploadFile,
} from "@matchwire/storage";
import { assertFetchableUrl } from "@matchwire/vc";
import type { Browser, LaunchOptions } from "playwright-core";
import { withWord } from "./import-source-shared";
import { openThumbnailNetworkGate, type ThumbnailNetworkGate } from "./thumbnail-browser-network";

/**
 * The `profile_import:render_thumbnail` task body grows one tray row's
 * shelf thumbnail (ADR-0154) — a lane fully independent of the
 * extraction task: a failed extraction can still hold a snapshot, and a
 * failed thumbnail never delays or fails the import. Every DB read/write
 * goes through the `profile-import-sources.ts` choke points; renderers are
 * injectable seams so the job's logic tests without a real Chromium.
 *
 * Outcome contract (the deliver-person-webhook band):
 * - image rendered + stored → `ready` (+ `thumbnail_ref`), done.
 * - transient failure (storage hiccup, browser launch, slow network) →
 *   THROW so Graphile's backoff retries — unless this was the last
 *   attempt, which converts to `failed`.
 * - permanent failure (corrupt PDF, refused/unreachable URL, oversized
 *   image, no Chromium in this install) → `failed`, no throw.
 * `failed` costs only the file-kind icon fallback — the shelf keeps
 * working, so there is no user-facing error vocabulary. A failure is said in
 * the job's own closed words: a thrown one reaches the worker's log, the
 * queue row's `last_error` and the error report, and one that settles the
 * lane `failed` is one line of the worker's log. Nothing the browser,
 * Playwright, the store or the PDF renderer wrote is copied — Playwright
 * appends the browser's stderr to the errors it throws, and the browser
 * writes a page's console lines there with the page's URL (ADR-0020).
 *
 * The thumbnail is a stored object like the original: its key lives under
 * the row's `imports/<person>/` prefix (`thumbnails/` segment), so the
 * erasure edge and the nightly removal of unnamed files cover it by
 * construction.
 */

/** Injectable seams + the Graphile attempt counters (helpers.job). */
export interface RenderImportThumbnailDeps {
  /** Current attempt number (1-based) — `helpers.job.attempts`. */
  attempt: number;
  /** The job's retry budget — `helpers.job.max_attempts`. */
  maxAttempts: number;
  /** Binary storage read seam, defaulting to `getFileBytes`. */
  readFileBytes?: (key: string) => Promise<Uint8Array>;
  /** Storage upload seam, defaulting to `uploadFile` (returns the suffixed key). */
  uploadObject?: (
    key: string,
    body: Uint8Array,
    contentType: string,
    column: StoredFileColumn,
  ) => Promise<{ key: string }>;
  /** Storage delete seam for the lost-race compensation, defaulting to `deleteFile`. */
  deleteObject?: (key: string) => Promise<void>;
  /** PDF page-1 renderer seam (PNG bytes), defaulting to unpdf + @napi-rs/canvas. */
  renderPdfThumbnail?: (bytes: Uint8Array) => Promise<Uint8Array>;
  /** URL first-view screenshot seam (JPEG bytes), defaulting to playwright-core + bundled Chromium. */
  captureUrlScreenshot?: (url: string) => Promise<Uint8Array>;
}

/** Internal failure classification — never a user-facing vocabulary. */
export class ThumbnailRenderError extends Error {
  readonly transient: boolean;
  constructor(transient: boolean, message: string) {
    super(`thumbnail render: ${message}`);
    this.transient = transient;
  }
}

/** The storage package's closed word, when the error is its own. */
function storageWord(error: unknown): string | undefined {
  return error instanceof StorageError ? error.word : undefined;
}

/**
 * A capture that failed after the browser started, as a retryable failure:
 * `timeout` for Playwright's timeout, `browser_closed` when the browser this
 * capture started is no longer connected — Playwright gives that error no
 * name of its own, so the browser is asked, not the error.
 */
function screenshotFailure(error: unknown, browser: Browser): ThumbnailRenderError {
  if (error instanceof ThumbnailRenderError) return error;
  const word =
    error instanceof Error && error.name === "TimeoutError"
      ? "timeout"
      : browser.isConnected()
        ? undefined
        : "browser_closed";
  return new ThumbnailRenderError(true, withWord("url screenshot failed", word));
}

/**
 * The screenshot context's request filter: true aborts the request. A
 * request the context routes — the navigation, a subresource — whose
 * written form the import fetch's guard refuses is aborted before it reaches
 * the network. Redirect hops the browser follows on its own are not routed;
 * every connection, theirs included, is held by the capture's network gate
 * (`thumbnail-browser-network.ts`).
 */
export function shouldAbortThumbnailRequest(url: string): boolean {
  try {
    assertFetchableUrl(url);
    return false;
  } catch {
    return true;
  }
}

/** Where the image-bundled Chromium lives (alpine apk paths); env overrides for local dev. */
const CHROMIUM_FALLBACK_PATHS = ["/usr/bin/chromium-browser", "/usr/bin/chromium"];

function resolveChromiumPath(): string {
  // The env override is checked like the fallbacks: a package layout that
  // moved the binary must degrade to the next candidate, not burn every
  // retry on a fixed ENV path.
  const fromEnv = process.env.MW_CHROMIUM_PATH;
  const envOverridePaths = fromEnv !== undefined && fromEnv !== "" ? [fromEnv] : [];
  for (const path of [...envOverridePaths, ...CHROMIUM_FALLBACK_PATHS]) {
    if (existsSync(path)) return path;
  }
  // Permanent for this install: retrying grows no browser. The shelf shows
  // the file-kind icon — honest degradation, never a blocked import.
  throw new ThumbnailRenderError(
    false,
    "no Chromium executable (set MW_CHROMIUM_PATH or install chromium)",
  );
}

/** Default PDF arm: unpdf's page renderer over the prebuilt-binary canvas. */
async function defaultRenderPdfThumbnail(bytes: Uint8Array): Promise<Uint8Array> {
  const { renderPageAsImage } = await import("unpdf");
  // Copy: pdf.js transfers the buffer it is handed.
  const image = await renderPageAsImage(new Uint8Array(bytes), 1, {
    canvasImport: () => import("@napi-rs/canvas"),
    width: THUMBNAIL_WIDTH,
  });
  return new Uint8Array(image);
}

/** The URL arm's own seams: the network gate and the browser launch. */
export interface UrlScreenshotSeams {
  openNetworkGate?: () => Promise<ThumbnailNetworkGate>;
  launchBrowser?: (options: LaunchOptions) => Promise<Browser>;
}

async function launchChromium(options: LaunchOptions): Promise<Browser> {
  const { chromium } = await import("playwright-core");
  return await chromium.launch(options);
}

/**
 * Default URL arm: the bundled Chromium renders the first view at
 * 1280x800 and screenshots it as JPEG. The browser's only way out is the
 * capture's own network gate (`thumbnail-browser-network.ts`), loopback
 * included: every connection its network stack opens — the navigation, each
 * redirect hop, subresources, workers — is checked there, name and resolved
 * addresses, and opened to a checked address. WebRTC sends no UDP around the
 * proxy, and the browser resolves no name itself, so a lane that skipped the
 * proxy would still find no name. The context's route aborts what the guard
 * refuses by its written form before it reaches the gate. The lanes that
 * route does not see are closed outright: Service Workers are disabled, WebSocket
 * connections never reach a server (`routeWebSocket` mock on the context),
 * and downloads are refused (`acceptDownloads: false` — the Playwright
 * default is true).
 */
export async function captureUrlScreenshot(
  url: string,
  seams: UrlScreenshotSeams = {},
): Promise<Uint8Array> {
  const executablePath = resolveChromiumPath();
  let gate: ThumbnailNetworkGate;
  try {
    gate = await (seams.openNetworkGate ?? openThumbnailNetworkGate)();
  } catch {
    // Without the gate the browser would have no checked way out: start nothing.
    throw new ThumbnailRenderError(true, "network gate did not open");
  }
  try {
    return await captureThroughGate(url, executablePath, gate, seams);
  } finally {
    await gate.close();
  }
}

async function captureThroughGate(
  url: string,
  executablePath: string,
  gate: ThumbnailNetworkGate,
  seams: UrlScreenshotSeams,
): Promise<Uint8Array> {
  let browser: Browser;
  try {
    browser = await (seams.launchBrowser ?? launchChromium)({
      executablePath,
      // `<-loopback>` sends loopback through the gate too; Chromium's default
      // would connect there directly.
      proxy: { server: gate.server, bypass: "<-loopback>" },
      // The container is the sandbox boundary: the worker image runs as a
      // non-root user without the kernel privileges Chromium's own sandbox
      // needs, and the page can reach nothing the gate refuses.
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--hide-scrollbars",
        // The headless shell reads the first, a full Chromium the second.
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        // The rules apply to address literals too; the gate's own address is
        // the one exception, or the browser could not reach the gate.
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      ],
    });
  } catch {
    throw new ThumbnailRenderError(true, "chromium launch failed");
  }
  let shot: Uint8Array;
  try {
    shot = await shootFirstView(browser, url);
  } catch (error) {
    // Read before the close: a browser this capture closed reads as disconnected.
    const failure = screenshotFailure(error, browser);
    await browser.close().catch(() => {});
    throw failure;
  }
  try {
    await browser.close();
  } catch {
    throw new ThumbnailRenderError(true, "url screenshot failed");
  }
  return shot;
}

async function shootFirstView(browser: Browser, url: string): Promise<Uint8Array> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "reduce",
    acceptDownloads: false,
    serviceWorkers: "block",
  });
  // WebSocket upgrades bypass `context.route`; a handler that never calls
  // `connectToServer` leaves every socket the context opens dead in the water.
  await context.routeWebSocket(/.*/, () => {});
  await context.route("**/*", async (route) => {
    if (shouldAbortThumbnailRequest(route.request().url())) {
      await route.abort();
      return;
    }
    await route.continue();
  });
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "load", timeout: THUMBNAIL_URL_TIMEOUT_MS });
  } catch (error) {
    // A slow page screenshots whatever rendered inside the budget; a
    // refused/unreachable navigation is permanent — no retry improves it.
    if ((error as Error).name !== "TimeoutError") {
      throw new ThumbnailRenderError(false, "navigation failed");
    }
  }
  const shot = await page.screenshot({ type: "jpeg", quality: THUMBNAIL_JPEG_QUALITY });
  return new Uint8Array(shot);
}

async function produceThumbnail(
  kind: "pdf" | "url",
  ref: string,
  deps: RenderImportThumbnailDeps,
): Promise<Uint8Array> {
  if (kind === "pdf") {
    let bytes: Uint8Array;
    try {
      bytes = await (deps.readFileBytes ?? getFileBytes)(ref);
    } catch (error) {
      throw new ThumbnailRenderError(
        true,
        withWord("stored file read-back failed", storageWord(error)),
      );
    }
    try {
      return await (deps.renderPdfThumbnail ?? defaultRenderPdfThumbnail)(bytes);
    } catch (error) {
      if (error instanceof ThumbnailRenderError) throw error;
      // A PDF that will not render today will not render tomorrow.
      throw new ThumbnailRenderError(false, "pdf render failed");
    }
  }
  // Re-guard the top-level URL at run time — the registration-time check
  // does not bind a row that has been sitting in the queue.
  if (shouldAbortThumbnailRequest(ref)) {
    throw new ThumbnailRenderError(false, "url refused by the fetch guard");
  }
  return await (deps.captureUrlScreenshot ?? captureUrlScreenshot)(ref);
}

function throwTransientFailure(error: unknown, deps: RenderImportThumbnailDeps) {
  // A failed statement is copied as its statement, never its parameters (ADR-0247).
  const failure =
    error instanceof ThumbnailRenderError
      ? error
      : new ThumbnailRenderError(true, error instanceof Error ? errorLogMessage(error) : "unknown");
  if (failure.transient && deps.attempt < deps.maxAttempts) {
    // The lane stays `processing`; Graphile's backoff owns the schedule.
    throw failure;
  }
}

export async function renderImportThumbnail(
  db: AnyDb,
  payload: RenderImportThumbnailPayload,
  deps: RenderImportThumbnailDeps,
): Promise<void> {
  // Row gone (deleted from the shelf, person erased) or lane settled/absent:
  // idempotent no-op — a stale retry never regresses a finished thumbnail.
  const row = await getImportSourceForProcessing(db, payload.sourceId);
  if (row === null) return;
  if (row.thumbnailStatus !== "queued" && row.thumbnailStatus !== "processing") return;

  const claimed = await markImportSourceThumbnailProcessing(db, row.id);
  if (claimed === null) return;

  try {
    const kind = importSourceThumbnailKind(claimed.kind, claimed.ref);
    if (kind === null) {
      // A lane open on an ineligible row is a registration bug — settle it
      // honestly instead of spinning the retry budget.
      await markImportSourceThumbnailFailed(db, claimed.id);
      return;
    }
    const image = await produceThumbnail(kind, claimed.ref, deps);
    if (image.byteLength > THUMBNAIL_MAX_BYTES) {
      throw new ThumbnailRenderError(false, `image exceeds ${THUMBNAIL_MAX_BYTES} bytes`);
    }
    const extension = kind === "pdf" ? "png" : "jpg";
    const contentType = kind === "pdf" ? "image/png" : "image/jpeg";
    // Person-scoped key: a tray row's material is the person's, and
    // a person belongs to no organization (ADR-0070). Existing objects keep
    // their old key — every reader takes the row's stored `ref` verbatim.
    const key = `imports/${claimed.personId}/thumbnails/${claimed.id}.${extension}`;
    let uploaded: { key: string };
    try {
      uploaded = await (deps.uploadObject ?? uploadFile)(
        key,
        image,
        contentType,
        "profile_import_sources.thumbnail_ref",
      );
    } catch (error) {
      throw new ThumbnailRenderError(true, withWord("thumbnail upload failed", storageWord(error)));
    }
    let settled: Awaited<ReturnType<typeof markImportSourceThumbnailReady>>;
    try {
      settled = await markImportSourceThumbnailReady(db, claimed.id, uploaded.key);
    } catch (error) {
      // The settle write itself failed (DB hiccup): a retry re-uploads under
      // a fresh suffixed key, so delete this one first — best-effort, the
      // nightly run stays the backstop for a store that is also failing.
      try {
        await (deps.deleteObject ?? deleteFile)(uploaded.key);
      } catch {
        // The orphan is the lesser failure; surface the settle error.
      }
      throw new ThumbnailRenderError(
        true,
        `thumbnail settle failed: ${error instanceof Error ? errorLogMessage(error) : "unknown"}`,
      );
    }
    if (settled === null) {
      // The row vanished between upload and settle (deleted mid-render):
      // never leave the fresh object orphaned. `deleteFile` is idempotent.
      await (deps.deleteObject ?? deleteFile)(uploaded.key);
    }
  } catch (error) {
    throwTransientFailure(error, deps);
    // Settled `failed`, the queue records nothing: say why in one closed line.
    console.warn(
      error instanceof ThumbnailRenderError
        ? error.message
        : "thumbnail render: unclassified failure",
    );
    await markImportSourceThumbnailFailed(db, payload.sourceId);
  }
}
