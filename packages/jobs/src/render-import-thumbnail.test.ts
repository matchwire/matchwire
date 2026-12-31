import {
  getImportSourceForProcessing,
  markImportSourceThumbnailFailed,
  markImportSourceThumbnailProcessing,
  markImportSourceThumbnailReady,
} from "@matchwire/db";
import { StorageError } from "@matchwire/storage";
import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LaunchOptions } from "playwright-core";
import {
  captureUrlScreenshot,
  type RenderImportThumbnailDeps,
  renderImportThumbnail,
  shouldAbortThumbnailRequest,
  ThumbnailRenderError,
} from "./render-import-thumbnail";

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getImportSourceForProcessing: vi.fn(),
  markImportSourceThumbnailProcessing: vi.fn(),
  markImportSourceThumbnailReady: vi.fn(),
  markImportSourceThumbnailFailed: vi.fn(),
}));

// The browser does not route redirect hops. The network tests cover those separately.

describe("shouldAbortThumbnailRequest", () => {
  it("passes public https URLs through", () => {
    expect(shouldAbortThumbnailRequest("https://example.com/portfolio")).toBe(false);
    expect(shouldAbortThumbnailRequest("https://cdn.example.com/site.css?v=3")).toBe(false);
  });

  it("aborts everything the SSRF guard refuses — schemes, private targets, credentials, garbage", () => {
    // Each refusal kind is the guard's own suite (`@matchwire/vc`'s url-guard); this filter only
    // has to carry a refusal and an unparseable string through to an abort.
    for (const url of ["https://169.254.169.254/latest/meta-data", "not a url"]) {
      expect(shouldAbortThumbnailRequest(url)).toBe(true);
    }
  });
});

/**
 * A failed statement reaches the thumbnail lane's own failure as its
 * statement, never its parameters: that failure is what the task throws, and
 * Graphile Worker writes it to the queue row's `last_error` (ADR-0247).
 */
describe("renderImportThumbnail copies a failed statement without its parameters", () => {
  const MARK = "probe-thumbnail-param-mark-e41f90";
  const STATEMENT = 'update "import_sources" set "thumbnail_ref" = $1 where "id" = $2';
  const row = {
    id: "source-1",
    personId: "person-1",
    kind: "url",
    ref: "https://example.com/portfolio",
    thumbnailStatus: "queued",
  };

  afterEach(() => {
    vi.clearAllMocks();
  });

  const branches: ReadonlyArray<
    readonly [string, (deps: RenderImportThumbnailDeps) => void, string]
  > = [
    [
      "the settle write fails",
      () => {
        vi.mocked(markImportSourceThumbnailReady).mockRejectedValueOnce(
          new DrizzleQueryError(STATEMENT, [MARK, row.id]),
        );
      },
      `thumbnail render: thumbnail settle failed: Failed query: ${STATEMENT}`,
    ],
    [
      "a failed statement reaches the lane's catch-all",
      (deps) => {
        deps.captureUrlScreenshot = async () => {
          throw new DrizzleQueryError(STATEMENT, [MARK, row.id]);
        };
      },
      `thumbnail render: Failed query: ${STATEMENT}`,
    ],
  ];

  it.each(branches)("%s", async (_label, arrange, expected) => {
    vi.mocked(getImportSourceForProcessing).mockResolvedValueOnce(row as never);
    vi.mocked(markImportSourceThumbnailProcessing).mockResolvedValueOnce(row as never);
    const deps: RenderImportThumbnailDeps = {
      attempt: 1,
      maxAttempts: 3,
      captureUrlScreenshot: async () => new Uint8Array([1, 2, 3]),
      uploadObject: async (key) => ({ key }),
      deleteObject: async () => {},
    };
    arrange(deps);

    const thrown = await renderImportThumbnail({} as never, { sourceId: row.id }, deps).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(ThumbnailRenderError);
    expect((thrown as ThumbnailRenderError).transient).toBe(true);
    expect((thrown as ThumbnailRenderError).message).toBe(expected);
    expect((thrown as ThumbnailRenderError).message).not.toContain(MARK);
    expect(markImportSourceThumbnailFailed).not.toHaveBeenCalled();
  });
});

// CI runs these tests without Chromium.
describe("captureUrlScreenshot", () => {
  const original = process.env.MW_CHROMIUM_PATH;
  afterEach(() => {
    if (original === undefined) delete process.env.MW_CHROMIUM_PATH;
    else process.env.MW_CHROMIUM_PATH = original;
  });

  it("starts no browser, and fails for a retry, when the network gate does not open", async () => {
    // Any file that exists stands in for the executable: the launch is the seam.
    process.env.MW_CHROMIUM_PATH = process.execPath;
    const launchBrowser = vi.fn(async () => {
      throw new Error("never launched");
    });
    const thrown = await captureUrlScreenshot("https://example.com/portfolio", {
      openNetworkGate: async () => {
        throw new Error("EADDRINUSE 127.0.0.1");
      },
      launchBrowser,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(ThumbnailRenderError);
    expect((thrown as ThumbnailRenderError).transient).toBe(true);
    expect((thrown as ThumbnailRenderError).message).toBe(
      "thumbnail render: network gate did not open",
    );
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it("launches the browser with the gate as its only way out, and closes the gate after", async () => {
    process.env.MW_CHROMIUM_PATH = process.execPath;
    const close = vi.fn(async () => {});
    const launched: LaunchOptions[] = [];
    const thrown = await captureUrlScreenshot("https://example.com/portfolio", {
      openNetworkGate: async () => ({ server: "http://127.0.0.1:9", close }),
      launchBrowser: async (options) => {
        launched.push(options);
        throw new Error("launch stops here");
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((thrown as ThumbnailRenderError).transient).toBe(true);
    expect(launched).toHaveLength(1);
    expect(launched[0]?.executablePath).toBe(process.execPath);
    expect(launched[0]?.proxy).toEqual({ server: "http://127.0.0.1:9", bypass: "<-loopback>" });
    expect(launched[0]?.args).toEqual(
      expect.arrayContaining([
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      ]),
    );
    expect(close).toHaveBeenCalledTimes(1);
  });
});

/**
 * What the job says when a renderer, the browser or the store fails: its own
 * closed sentence, never the text the failing part wrote. A thrown sentence is
 * what Graphile Worker writes to the worker's log and the queue row's
 * `last_error` and what the error report carries; a failure that settles the
 * lane `failed` is one line of the worker's log (ADR-0020). Every seam below
 * fails with a mark in its message — where a URL, a page's console line or a
 * store's key would be — and the sentence must be exactly the closed one.
 */
describe("renderImportThumbnail names a failure in closed words", () => {
  const MARK = "probe-thumbnail-wording-mark-7c3a51";
  const marked = (name = "Error") =>
    Object.assign(new Error(`${MARK} at https://${MARK}.test/`), { name });
  const urlRow = {
    id: "source-1",
    personId: "person-1",
    kind: "url",
    ref: "https://example.com/portfolio",
    thumbnailStatus: "queued",
  };
  const pdfRow = { ...urlRow, kind: "file_document", ref: "imports/person-1/documents/cv.pdf" };
  const original = process.env.MW_CHROMIUM_PATH;

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    if (original === undefined) delete process.env.MW_CHROMIUM_PATH;
    else process.env.MW_CHROMIUM_PATH = original;
  });

  /** A browser that gets as far as `step` and fails there with `error`. */
  function failingBrowser(
    step: "newContext" | "goto" | "screenshot",
    error: Error,
    connected = true,
  ) {
    const fail = async () => {
      throw error;
    };
    const page = {
      goto: step === "goto" ? fail : async () => null,
      screenshot: step === "screenshot" ? fail : async () => Buffer.from([1]),
    };
    const context = {
      routeWebSocket: async () => {},
      route: async () => {},
      newPage: async () => page,
    };
    return {
      newContext: step === "newContext" ? fail : async () => context,
      isConnected: () => connected,
      close: async () => {},
    };
  }

  /** The default URL arm on a fake gate and a fake browser launch. */
  function urlArm(
    launch: () => Promise<unknown>,
  ): RenderImportThumbnailDeps["captureUrlScreenshot"] {
    process.env.MW_CHROMIUM_PATH = process.execPath;
    return (url) =>
      captureUrlScreenshot(url, {
        openNetworkGate: async () => ({ server: "http://127.0.0.1:9", close: async () => {} }),
        launchBrowser: launch as never,
      });
  }

  type Arrange = (deps: RenderImportThumbnailDeps) => void;
  const cases: ReadonlyArray<readonly [string, typeof urlRow, Arrange, string, boolean]> = [
    [
      "the browser does not launch",
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = urlArm(async () => {
          throw marked();
        });
      },
      "chromium launch failed",
      true,
    ],
    [
      "the navigation fails",
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = urlArm(async () => failingBrowser("goto", marked()));
      },
      "navigation failed",
      false,
    ],
    [
      "the context cannot be made",
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = urlArm(async () => failingBrowser("newContext", marked()));
      },
      "url screenshot failed",
      true,
    ],
    [
      "the screenshot times out",
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = urlArm(async () =>
          failingBrowser("screenshot", marked("TimeoutError")),
        );
      },
      "url screenshot failed (timeout)",
      true,
    ],
    [
      "the browser is gone when the screenshot fails",
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = urlArm(async () =>
          failingBrowser("screenshot", marked(), false),
        );
      },
      "url screenshot failed (browser_closed)",
      true,
    ],
    [
      "the stored file read-back fails in the store",
      pdfRow,
      (deps) => {
        deps.readFileBytes = async () => {
          throw new StorageError("get", "store_404, NoSuchKey");
        };
      },
      "stored file read-back failed (store_404, NoSuchKey)",
      true,
    ],
    [
      "the read seam throws something else",
      pdfRow,
      (deps) => {
        deps.readFileBytes = async () => {
          throw marked();
        };
      },
      "stored file read-back failed",
      true,
    ],
    [
      "the PDF does not render",
      pdfRow,
      (deps) => {
        deps.renderPdfThumbnail = async () => {
          throw marked();
        };
      },
      "pdf render failed",
      false,
    ],
    [
      "the upload fails in the store",
      pdfRow,
      (deps) => {
        deps.uploadObject = async () => {
          throw new StorageError("put", "store_403, AccessDenied");
        };
      },
      "thumbnail upload failed (store_403, AccessDenied)",
      true,
    ],
    [
      "the upload seam throws something else",
      pdfRow,
      (deps) => {
        deps.uploadObject = async () => {
          throw marked();
        };
      },
      "thumbnail upload failed",
      true,
    ],
  ];

  async function run(row: typeof urlRow, arrange: Arrange, attempt: number) {
    vi.mocked(getImportSourceForProcessing).mockResolvedValueOnce(row as never);
    vi.mocked(markImportSourceThumbnailProcessing).mockResolvedValueOnce(row as never);
    vi.mocked(markImportSourceThumbnailReady).mockResolvedValueOnce(row as never);
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...parts: unknown[]) => {
      warned.push(parts.map(String).join(" "));
    });
    const deps: RenderImportThumbnailDeps = {
      attempt,
      maxAttempts: 3,
      readFileBytes: async () => new Uint8Array([1]),
      renderPdfThumbnail: async () => new Uint8Array([1]),
      captureUrlScreenshot: async () => new Uint8Array([1]),
      uploadObject: async (key) => ({ key }),
      deleteObject: async () => {},
    };
    arrange(deps);
    const thrown = await renderImportThumbnail({} as never, { sourceId: row.id }, deps).then(
      () => undefined,
      (error: unknown) => error,
    );
    return { thrown, warned };
  }

  it.each(cases)("%s", async (_label, row, arrange, sentence, transient) => {
    const expected = `thumbnail render: ${sentence}`;
    const first = await run(row, arrange, 1);
    if (transient) {
      // A retry is left: the sentence is thrown, the lane stays `processing`.
      expect((first.thrown as ThumbnailRenderError).message).toBe(expected);
      expect((first.thrown as ThumbnailRenderError).cause).toBeUndefined();
      expect(first.warned).toEqual([]);
      expect(markImportSourceThumbnailFailed).not.toHaveBeenCalled();
    } else {
      // Not retried: the first attempt already settles `failed` with the line.
      expect(first.thrown).toBeUndefined();
      expect(first.warned).toEqual([expected]);
      expect(markImportSourceThumbnailFailed).toHaveBeenCalledTimes(1);
      return;
    }
    // The last attempt settles `failed` and says the same sentence in the log.
    vi.clearAllMocks();
    const last = await run(row, arrange, 3);
    expect(last.thrown).toBeUndefined();
    expect(last.warned).toEqual([expected]);
    expect(markImportSourceThumbnailFailed).toHaveBeenCalledTimes(1);
  });

  it("reads the browser before closing it, and a failed close does not replace the failure", async () => {
    let connected = true;
    const browser = {
      ...failingBrowser("screenshot", marked()),
      isConnected: () => connected,
      close: async () => {
        connected = false;
        throw marked();
      },
    };
    const { thrown } = await run(
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = urlArm(async () => browser);
      },
      1,
    );
    expect((thrown as ThumbnailRenderError).message).toBe(
      "thumbnail render: url screenshot failed",
    );
  });

  it("names a failed close after a good shot by the same closed sentence", async () => {
    const browser = {
      ...failingBrowser("screenshot", marked()),
      newContext: async () => ({
        routeWebSocket: async () => {},
        route: async () => {},
        newPage: async () => ({ goto: async () => null, screenshot: async () => Buffer.from([1]) }),
      }),
      isConnected: () => false,
      close: async () => {
        throw marked();
      },
    };
    const { thrown } = await run(
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = urlArm(async () => browser);
      },
      1,
    );
    expect((thrown as ThumbnailRenderError).message).toBe(
      "thumbnail render: url screenshot failed",
    );
  });

  it("logs a fixed line, not the error's text, for an unclassified failure on the last attempt", async () => {
    const { thrown, warned } = await run(
      urlRow,
      (deps) => {
        deps.captureUrlScreenshot = async () => {
          throw marked();
        };
      },
      3,
    );
    expect(thrown).toBeUndefined();
    expect(warned).toEqual(["thumbnail render: unclassified failure"]);
    expect(markImportSourceThumbnailFailed).toHaveBeenCalledTimes(1);
  });
});
