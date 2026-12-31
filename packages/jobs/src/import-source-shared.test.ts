import { readFile } from "node:fs/promises";
import { jobImportFragmentSchema } from "@matchwire/schema";
import { StorageError } from "@matchwire/storage";
import { GuardedFetchError, UrlGuardError } from "@matchwire/vc";
import { APICallError, RetryError } from "ai";
import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  extractStoredDocumentText,
  fetchUrlText,
  ImportFailure,
  type ImportFetchFn,
  normalizeUrlFields,
  toImportFailure,
} from "./import-source-shared";
import { parseExtractedFragment } from "./process-import-source";
import { parseOrgExtractedAnswer } from "./process-org-import-source";

/**
 * The extension-dispatched document text extraction is pure I/O-seam code —
 * no database involved — so the format dispatch and failure classification
 * are proven here; the DB-backed worker flow (row transitions, retries)
 * lives in the integration suites.
 */

const fixture = (name: string) =>
  readFile(new URL(`./testing/fixtures/${name}`, import.meta.url)).then(
    (buf) => new Uint8Array(buf),
  );

const reader = (bytes: Uint8Array) => async () => bytes;

// Marks standing in for what a provider's wording, a key and a sent body
// would carry, and for a line of the model's answer. None is a credential.
const WORDING_MARK = "WORDMARK-not-a-provider-sentence";
const KEY_MARK = "KEYMARK-not-a-key";
const BODY_MARK = "BODYMARK-not-a-document-line";
const marked = `${WORDING_MARK} key ${KEY_MARK} sent ${BODY_MARK}`;

const failedCall = (statusCode: number | undefined, isRetryable: boolean) =>
  new APICallError({
    url: "http://127.0.0.1/v1/messages",
    requestBodyValues: { prompt: BODY_MARK },
    responseBody: marked,
    message: marked,
    statusCode,
    isRetryable,
  });

/** What the SDK throws once its own retries are used up: the attempts, wrapped. */
const afterRetries = (last: unknown) =>
  new RetryError({
    message: `Failed after 3 attempts. Last error: ${marked}`,
    reason: "maxRetriesExceeded",
    errors: [failedCall(500, true), last],
  });

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
};

describe("toImportFailure", () => {
  it("passes an already-classified ImportFailure through unchanged", () => {
    const failure = new ImportFailure("fetch_failed", false, "redirect loop exhausted");
    expect(toImportFailure(failure)).toBe(failure);
  });

  // Every provider answer persists as `extraction_unavailable` — to the user
  // "the service could not read it right now" — and the worker's retry follows
  // the SDK's verdict on the attempt the word was read from.
  describe.each([
    { status: 401, isRetryable: false, word: "provider_401" },
    { status: 400, isRetryable: false, word: "provider_400" },
    { status: 429, isRetryable: true, word: "provider_429" },
    { status: 500, isRetryable: true, word: "provider_500" },
    { status: 529, isRetryable: true, word: "provider_529" },
    { status: undefined, isRetryable: true, word: "provider_unreachable" },
    { status: 200, isRetryable: false, word: "degraded_response" },
  ])("a model call the provider answered $word", ({ status, isRetryable, word }) => {
    it.each([
      { shape: "as the SDK threw it", wrap: (error: APICallError): unknown => error },
      { shape: "wrapped after the SDK's retries", wrap: afterRetries },
    ])("names the word and nothing the provider wrote ($shape)", ({ wrap }) => {
      const failure = toImportFailure(wrap(failedCall(status, isRetryable)));
      expect(failure.message).toBe(`import source: extraction unavailable (${word})`);
      expect(failure).toMatchObject({ code: "extraction_unavailable", transient: isRetryable });
    });
  });

  it.each([
    {
      failure: "an API-call error whose status is not an HTTP status",
      error: (): unknown => failedCall(700, false),
      expected: {
        code: "extraction_unavailable",
        transient: false,
        message: "import source: model call failed (AI_APICallError)",
      },
    },
    {
      failure: "used-up retries whose last attempt was not the provider's answer",
      error: (): unknown => afterRetries(new Error(marked)),
      expected: {
        code: "extraction_failed",
        transient: true,
        message: "import source: model call failed (AI_RetryError)",
      },
    },
    {
      failure: "an SDK error whose type name is more than the prefix and letters",
      error: (): unknown => Object.assign(new Error(marked), { name: `AI_${WORDING_MARK}` }),
      expected: {
        code: "extraction_failed",
        transient: true,
        message: "import source: model call failed",
      },
    },
  ])("names $failure by its type alone", ({ error, expected }) => {
    const failure = toImportFailure(error());
    expect(failure).toMatchObject(expected);
    expect(failure.message).toBe(expected.message);
  });

  describe("a model answer that cannot be read", () => {
    const notJson = `{"basics": {"name": ${BODY_MARK} a line of the answer }}`;
    const offContract = JSON.stringify({
      work: [{ name: 5, [BODY_MARK]: "x", position: BODY_MARK }],
      skillsRequired: BODY_MARK,
      intro: 7,
    });
    const readers = [
      {
        tray: "candidate",
        read: (answer: string): unknown => parseExtractedFragment(answer),
        kinds: "invalid_type, unrecognized_keys",
      },
      {
        tray: "employer",
        read: (answer: string): unknown => parseOrgExtractedAnswer(jobImportFragmentSchema, answer),
        kinds: "invalid_type",
      },
    ];

    it.each(readers)("says the answer is not JSON and quotes none of it ($tray)", ({ read }) => {
      const failure = toImportFailure(thrownBy(() => read(notJson)));
      expect(failure.message).toBe("import source: model answer is not JSON");
      expect(failure).toMatchObject({ code: "extraction_failed", transient: true });
    });

    it.each(readers)(
      "names the kinds of a contract failure and no key ($tray)",
      ({ read, kinds }) => {
        const failure = toImportFailure(thrownBy(() => read(offContract)));
        expect(failure.message).toBe(
          `import source: model answer does not fit the contract (${kinds})`,
        );
        expect(failure).toMatchObject({ code: "extraction_failed", transient: true });
      },
    );
  });

  it.each([
    {
      issues: "kinds in any order, twice, beside one that is no kind",
      codes: ["unrecognized_keys", BODY_MARK, "invalid_type", "unrecognized_keys"],
      message:
        "import source: model answer does not fit the contract (invalid_type, unrecognized_keys)",
    },
    {
      issues: "no kind at all",
      codes: [BODY_MARK],
      message: "import source: model answer does not fit the contract",
    },
  ])("names a contract failure by its kinds alone, once each and in order ($issues)", (row) => {
    const issues = row.codes.map((code) => ({ code, path: [BODY_MARK], message: BODY_MARK }));
    expect(toImportFailure(new z.ZodError(issues as never)).message).toBe(row.message);
  });

  it("classifies an error whose name is no string without throwing", () => {
    const nameless = Object.assign(new Error("boom"), { name: 5 });
    expect(toImportFailure(nameless)).toMatchObject({ code: "extraction_failed", transient: true });
  });

  it("classifies a plain unclassified Error as transient extraction_failed, in its own words", () => {
    const failure = toImportFailure(new Error("boom"));
    expect(failure).toMatchObject({ code: "extraction_failed", transient: true });
    expect(failure.message).toBe("import source: boom");
  });

  it("copies a failed statement as its statement, never its parameters (ADR-0247)", () => {
    const mark = "probe-import-param-mark-0b7c3e";
    const statement = 'update "import_sources" set "status" = $1 where "id" = $2';
    const failure = toImportFailure(new DrizzleQueryError(statement, ["failed", mark]));
    expect(failure).toMatchObject({ code: "extraction_failed", transient: true });
    expect(failure.message).toBe(`import source: Failed query: ${statement}`);
  });
});

describe("fetchUrlText status classification", () => {
  const respondingWith =
    (status: number): ImportFetchFn =>
    async () =>
      new Response("", { status, headers: { "content-type": "text/html" } });

  const failureOf = (status: number) =>
    fetchUrlText("https://example.com/profile", respondingWith(status)).then(
      () => null,
      (error: unknown) => error,
    );

  it("classifies 401/403 as permanent fetch_refused — the site refuses automated fetching", async () => {
    for (const status of [401, 403]) {
      const failure = await failureOf(status);
      expect(failure).toBeInstanceOf(ImportFailure);
      expect(failure).toMatchObject({ code: "fetch_refused", transient: false });
    }
  });

  it("keeps other client errors as permanent fetch_failed (404 = gone, not refused)", async () => {
    expect(await failureOf(404)).toMatchObject({ code: "fetch_failed", transient: false });
  });

  it("keeps server errors as transient fetch_failed", async () => {
    expect(await failureOf(503)).toMatchObject({ code: "fetch_failed", transient: true });
  });
});

describe("fetchUrlText reads a body under the size cap", () => {
  const MEBIBYTE = 1024 * 1024;

  /** An answer that names no length and hands over `mebibytes` one read at a time. */
  function chunkedPage(mebibytes: number) {
    let served = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (served === mebibytes) {
            controller.close();
            return;
          }
          served += 1;
          controller.enqueue(new Uint8Array(MEBIBYTE).fill(0x61));
        },
      },
      { highWaterMark: 0 },
    );
    const fetchImpl: ImportFetchFn = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    return { fetchImpl, served: () => served };
  }

  it("returns a body that names no length when it is at the cap", async () => {
    const { fetchImpl } = chunkedPage(2);
    expect(await fetchUrlText("https://example.com/profile", fetchImpl)).toHaveLength(2 * MEBIBYTE);
  });

  it("stops reading a body that names no length once it is over the cap", async () => {
    const { fetchImpl, served } = chunkedPage(16);
    await expect(fetchUrlText("https://example.com/profile", fetchImpl)).rejects.toMatchObject({
      code: "content_too_large",
      transient: false,
    });
    expect(served()).toBe(3);
  });

  it("decodes the body as UTF-8 across chunk boundaries", async () => {
    const bytes = new TextEncoder().encode("<p>職務経歴</p>");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const fetchImpl: ImportFetchFn = async () =>
      new Response(body, { headers: { "content-type": "text/html" } });
    expect(await fetchUrlText("https://example.com/profile", fetchImpl)).toBe("<p>職務経歴</p>");
  });
});

describe("fetchUrlText names a fetch that threw by a closed word", () => {
  const URL_MARK = `https://example.com/${KEY_MARK}?token=${BODY_MARK}`;
  const failureOf = (fetchImpl: ImportFetchFn) =>
    fetchUrlText("https://example.com/profile", fetchImpl).then(
      () => null,
      (error: unknown) => error,
    );
  const throwing =
    (thrown: unknown): ImportFetchFn =>
    async () => {
      throw thrown;
    };
  /** The runtime's shape: a fixed sentence, the host and port in the cause. */
  const runtimeError = (code: unknown) =>
    new TypeError(`fetch failed ${URL_MARK}`, {
      cause: Object.assign(new Error(`getaddrinfo ${String(code)} ${URL_MARK}`), { code }),
    });
  const answering =
    (answer: { status?: number; location?: string; body?: ReadableStream }): ImportFetchFn =>
    async () =>
      new Response(answer.body ?? "", {
        status: answer.status ?? 200,
        headers: {
          "content-type": "text/html",
          ...(answer.location !== undefined && { location: answer.location }),
        },
      });

  it.each([
    {
      thrown: "the runtime's code on the cause",
      error: runtimeError("ENOTFOUND"),
      message: "import source: URL fetch failed (ENOTFOUND)",
    },
    {
      thrown: "a code on the error itself",
      error: Object.assign(new Error(URL_MARK), { code: "ECONNRESET" }),
      message: "import source: URL fetch failed (ECONNRESET)",
    },
    {
      thrown: "a timeout",
      error: new DOMException(`timed out fetching ${URL_MARK}`, "TimeoutError"),
      message: "import source: URL fetch failed (timeout)",
    },
    {
      thrown: "a code that is no code",
      error: runtimeError(URL_MARK),
      message: "import source: URL fetch failed",
    },
    {
      thrown: "an error with neither",
      error: new Error(URL_MARK),
      message: "import source: URL fetch failed",
    },
    { thrown: "no error at all", error: URL_MARK, message: "import source: URL fetch failed" },
  ])("before the answer: $thrown", async ({ error, message }) => {
    const failure = await failureOf(throwing(error));
    expect(failure).toBeInstanceOf(ImportFailure);
    expect(failure).toMatchObject({ code: "fetch_failed", transient: true, message });
  });

  it.each([
    {
      cut: "the line dropped",
      error: new TypeError(`terminated ${URL_MARK}`, {
        cause: Object.assign(new Error(`other side closed ${URL_MARK}`), {
          code: "UND_ERR_SOCKET",
        }),
      }),
      message: "import source: URL body read failed (UND_ERR_SOCKET)",
    },
    {
      cut: "the body stalled",
      error: new DOMException(`timed out reading ${URL_MARK}`, "TimeoutError"),
      message: "import source: URL body read failed (timeout)",
    },
    {
      cut: "an error with no word",
      error: new Error(URL_MARK),
      message: "import source: URL body read failed",
    },
  ])(
    "mid-body ($cut): retried as extraction_failed, as an unclassified failure is",
    async (row) => {
      const failure = await failureOf(
        answering({
          body: new ReadableStream({
            pull: (controller) => controller.error(row.error),
          }),
        }),
      );
      expect(failure).toBeInstanceOf(ImportFailure);
      expect(failure).toMatchObject({
        code: "extraction_failed",
        transient: true,
        message: row.message,
      });
    },
  );

  it.each([
    {
      thrown: "an address rule refusing what the first URL's name resolved to",
      hops: [new UrlGuardError("private_address", URL_MARK)],
      expected: {
        code: "unfetchable_url",
        transient: false,
        message: "import source: URL refused by the SSRF guard (private_address)",
      },
    },
    {
      thrown: "an address rule refusing what a redirect target's name resolved to",
      hops: [
        { location: "https://example.com/next" },
        new UrlGuardError("private_address", URL_MARK),
      ],
      expected: {
        code: "unfetchable_url",
        transient: false,
        message: "import source: redirect target refused by the guard",
      },
    },
    {
      thrown: "an encoded body, which a retry never decodes",
      hops: [new GuardedFetchError("encoded_body")],
      expected: {
        code: "fetch_failed",
        transient: false,
        message: "import source: URL fetch failed (encoded_body)",
      },
    },
    {
      thrown: "any other guarded-fetch failure",
      hops: [new GuardedFetchError("no_usable_address")],
      expected: {
        code: "fetch_failed",
        transient: true,
        message: "import source: URL fetch failed (no_usable_address)",
      },
    },
  ])("the guarded fetch: $thrown", async ({ hops, expected }) => {
    const urls: string[] = [];
    const failure = await failureOf(async (url) => {
      urls.push(url);
      const hop = hops[urls.length - 1];
      if (hop instanceof Error) throw hop;
      return answering({ status: 302, location: hop?.location })(url, {} as never);
    });
    expect(failure).toBeInstanceOf(ImportFailure);
    expect(failure).toMatchObject(expected);
    expect(String((failure as Error).message)).not.toContain(KEY_MARK);
    expect(urls).toHaveLength(hops.length);
  });

  describe("the fetch's own deadline is `timeout`, whatever shape the runtime throws", () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    /** Settles once `signal` aborts, by throwing what the runtime would. */
    const onAbort = (signal: AbortSignal, thrown: Error) =>
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(thrown), { once: true });
      });

    it("before the answer", async () => {
      vi.useFakeTimers();
      const pending = failureOf((_url, init) =>
        onAbort(
          init.signal,
          Object.assign(new Error(URL_MARK), { name: "AbortError", code: "ABORT_ERR" }),
        ),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toMatchObject({
        code: "fetch_failed",
        transient: true,
        message: "import source: URL fetch failed (timeout)",
      });
    });

    it("mid-body", async () => {
      vi.useFakeTimers();
      const pending = failureOf((url, init) =>
        answering({
          body: new ReadableStream({
            pull: () =>
              onAbort(init.signal, Object.assign(new Error(URL_MARK), { code: "ECONNRESET" })),
          }),
        })(url, init),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toMatchObject({
        code: "extraction_failed",
        transient: true,
        message: "import source: URL body read failed (timeout)",
      });
    });
  });

  it("a redirect target that is no URL: retried as extraction_failed, the header unquoted", async () => {
    const failure = await failureOf(answering({ status: 302, location: `https://[${KEY_MARK}` }));
    expect(failure).toBeInstanceOf(ImportFailure);
    expect(failure).toMatchObject({
      code: "extraction_failed",
      transient: true,
      message: "import source: redirect target is not a URL",
    });
  });
});

describe("extractStoredDocumentText", () => {
  it("extracts PDF text via unpdf", async () => {
    const text = await extractStoredDocumentText(
      "imports/t/p/cv.pdf",
      reader(await fixture("resume.pdf")),
    );
    expect(text).toContain("Acme Corp");
  });

  it("extracts Word text via mammoth", async () => {
    const text = await extractStoredDocumentText(
      "imports/t/p/cv.docx",
      reader(await fixture("resume.docx")),
    );
    expect(text).toContain("Acme Corp");
    expect(text).toContain("Senior Software Engineer");
  });

  it("decodes .txt and .md as UTF-8, multibyte intact", async () => {
    const body = "山田太郎\nAcme Corp のシニアエンジニア";
    for (const ref of ["imports/t/p/resume.txt", "imports/t/p/resume.md"]) {
      expect(await extractStoredDocumentText(ref, reader(new TextEncoder().encode(body)))).toBe(
        body,
      );
    }
  });

  it("dispatches on the ref's extension case-insensitively", async () => {
    const body = "plain text";
    expect(
      await extractStoredDocumentText(
        "imports/t/p/RESUME.TXT",
        reader(new TextEncoder().encode(body)),
      ),
    ).toBe(body);
  });

  it("classifies a read-back failure as transient storage_unavailable", async () => {
    const failure = await extractStoredDocumentText("imports/t/p/cv.pdf", async () => {
      throw new Error("S3 down");
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ImportFailure);
    expect(failure).toMatchObject({ code: "storage_unavailable", transient: true });
  });

  it.each([
    {
      thrown: "the storage package's error",
      error: new StorageError("get", "store_403, AccessDenied"),
      message: "import source: stored file unavailable (store_403, AccessDenied)",
    },
    {
      thrown: "any other error, a key in its sentence",
      error: new Error(marked),
      message: "import source: stored file unavailable",
    },
    { thrown: "no error at all", error: marked, message: "import source: stored file unavailable" },
  ])("names a read-back failure by the storage word alone ($thrown)", async (row) => {
    const failure = await extractStoredDocumentText("imports/t/p/cv.pdf", async () => {
      throw row.error;
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ImportFailure);
    expect(failure).toMatchObject({
      code: "storage_unavailable",
      transient: true,
      message: row.message,
    });
  });

  it("classifies corrupt .docx bytes as permanent no_extractable_content", async () => {
    const failure = await extractStoredDocumentText(
      "imports/t/p/broken.docx",
      reader(new Uint8Array([0x00, 0x01, 0x02])),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: "no_extractable_content", transient: false });
  });

  it("classifies whitespace-only text as permanent no_extractable_content", async () => {
    const failure = await extractStoredDocumentText(
      "imports/t/p/blank.md",
      reader(new TextEncoder().encode(" \n\t")),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: "no_extractable_content", transient: false });
  });

  it("fails closed on a ref outside the extension vocabulary", async () => {
    for (const ref of ["imports/t/p/data.csv", "imports/t/p/no-extension"]) {
      const failure = await extractStoredDocumentText(ref, reader(new Uint8Array([1]))).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: "unsupported_kind", transient: false });
    }
  });
});

describe("normalizeUrlFields", () => {
  it("keeps valid absolute URLs, trimmed", () => {
    expect(normalizeUrlFields({ url: " https://example.com/me " }, "strip-url")).toEqual({
      url: "https://example.com/me",
    });
  });

  it("prefixes https:// onto scheme-less web addresses", () => {
    for (const [raw, repaired] of [
      ["github.com/yamada-taro", "https://github.com/yamada-taro"],
      ["medium.com/@yamada", "https://medium.com/@yamada"],
      ["www.example.co.jp", "https://www.example.co.jp"],
      ["example.com:8080/path?q=1", "https://example.com:8080/path?q=1"],
    ] as const) {
      expect(normalizeUrlFields({ url: raw }, "strip-url")).toEqual({ url: repaired });
    }
  });

  it("strip-url drops only the unrepairable url field, siblings survive", () => {
    for (const bad of ["portfolio", "user@example.com", "no dots here", 42, null]) {
      expect(normalizeUrlFields({ name: "Blog", url: bad }, "strip-url")).toEqual({
        name: "Blog",
      });
    }
  });

  it("repairs urls at any nesting depth", () => {
    expect(
      normalizeUrlFields(
        {
          basics: {
            url: "github.com/yamada-taro",
            profiles: [{ network: "Medium", url: "medium.com/@yamada" }],
          },
        },
        "strip-url",
      ),
    ).toEqual({
      basics: {
        url: "https://github.com/yamada-taro",
        profiles: [{ network: "Medium", url: "https://medium.com/@yamada" }],
      },
    });
  });

  it("strip-entry drops the containing array element", () => {
    expect(
      normalizeUrlFields(
        {
          links: [
            { label: "Careers page", url: "Only headline" },
            { label: "GitHub", url: "github.com/acme" },
          ],
        },
        "strip-entry",
      ),
    ).toEqual({ links: [{ label: "GitHub", url: "https://github.com/acme" }] });
  });

  it("strip-entry drops the array key when repair empties it (min(1) contracts)", () => {
    expect(
      normalizeUrlFields(
        { intro: "text", links: [{ label: "Company website", url: "Unknown destination" }] },
        "strip-entry",
      ),
    ).toEqual({ intro: "text" });
  });

  it("leaves non-url keys and primitives untouched", () => {
    const value = { homepage: "github.com/x", n: 1, flag: true, nothing: null, list: ["a"] };
    expect(normalizeUrlFields(value, "strip-url")).toEqual(value);
    expect(normalizeUrlFields("github.com/x", "strip-url")).toBe("github.com/x");
    expect(normalizeUrlFields(null, "strip-url")).toBeNull();
  });
});
