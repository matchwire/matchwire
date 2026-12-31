import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachmentDisposition,
  getFileText,
  isStorageConfigured,
  listFiles,
  uploadFile,
} from "./s3";

afterEach(() => {
  delete process.env.S3_BUCKET;
  delete process.env.S3_ACCESS_KEY_ID;
  delete process.env.S3_SECRET_ACCESS_KEY;
  delete process.env.S3_REGION;
  delete process.env.S3_ENDPOINT;
});

describe("storage env-gating", () => {
  it("uploadFile rejects when S3 env is unset", async () => {
    await expect(
      uploadFile("resume.pdf", "data", "application/pdf", "profile_import_sources.ref"),
    ).rejects.toThrow(/S3_BUCKET/);
  });

  it("uploadFile compiles only with a declared column for the key", async () => {
    // @ts-expect-error — the column that will hold the key is required.
    await expect(uploadFile("a.png", "data", "image/png")).rejects.toThrow();
    await expect(
      // @ts-expect-error — and it is one that the nightly run reads.
      uploadFile("a.png", "data", "image/png", "organizations.emblem"),
    ).rejects.toThrow();
  });

  it("listFiles rejects when S3 env is unset", async () => {
    await expect(listFiles()).rejects.toThrow(/S3_BUCKET/);
  });

  it("getFileText rejects when S3 env is unset", async () => {
    await expect(getFileText("imports/a/b/resume.json")).rejects.toThrow(/S3_BUCKET/);
  });
});

describe("attachmentDisposition", () => {
  it("carries an ASCII fallback plus the RFC 5987 UTF-8 form for non-ASCII display names", () => {
    expect(attachmentDisposition("Résumé (2026).pdf")).toBe(
      'attachment; filename="R_sum___2026_.pdf"; ' +
        "filename*=UTF-8''R%C3%A9sum%C3%A9%20%282026%29.pdf",
    );
  });

  it("plain ASCII names survive unchanged; an empty name falls back to download", () => {
    expect(attachmentDisposition("resume.pdf")).toBe(
      "attachment; filename=\"resume.pdf\"; filename*=UTF-8''resume.pdf",
    );
    expect(attachmentDisposition("")).toContain('filename="download"');
  });
});

describe("isStorageConfigured", () => {
  it("is false without the three required vars, never throwing", () => {
    expect(isStorageConfigured()).toBe(false);
    process.env.S3_BUCKET = "matchwire";
    process.env.S3_ACCESS_KEY_ID = "key";
    expect(isStorageConfigured()).toBe(false);
  });

  it("is true when bucket + key pair are all present and non-empty", () => {
    process.env.S3_BUCKET = "matchwire";
    process.env.S3_ACCESS_KEY_ID = "key";
    process.env.S3_SECRET_ACCESS_KEY = "secret";
    expect(isStorageConfigured()).toBe(true);
    process.env.S3_SECRET_ACCESS_KEY = "";
    expect(isStorageConfigured()).toBe(false);
  });
});

describe("optional S3 env left empty", () => {
  /** A presigned URL from a client built fresh under the current environment. */
  async function signedUrl(): Promise<string> {
    process.env.S3_BUCKET = "matchwire";
    process.env.S3_ACCESS_KEY_ID = "key";
    process.env.S3_SECRET_ACCESS_KEY = "secret";
    vi.resetModules();
    const { getDownloadUrl } = await import("./s3");
    return await getDownloadUrl("imports/a/b/resume.pdf");
  }

  it("an empty S3_REGION signs for the default region, as an unset one does", async () => {
    process.env.S3_REGION = "";
    expect(await signedUrl()).toContain("%2Fauto%2Fs3%2F");
  });

  it("an empty S3_ENDPOINT addresses the store an unset one does", async () => {
    const unset = new URL(await signedUrl());
    process.env.S3_ENDPOINT = "";
    const empty = new URL(await signedUrl());
    expect(empty.origin + empty.pathname).toBe(unset.origin + unset.pathname);
  });
});
