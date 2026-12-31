import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listFiles } from "./s3";

// Lives in its own file (own module instance) so the cached S3 client this
// suite creates cannot leak into s3.test.ts's env-gating assertions.

const FIRST_DAY = new Date("2026-01-01T00:00:00Z");
const SECOND_DAY = new Date("2026-01-02T00:00:00Z");
const THIRD_DAY = new Date("2026-01-03T00:00:00Z");

interface ListInput {
  Prefix?: string;
  ContinuationToken?: string;
}

describe("listFiles pagination", () => {
  beforeEach(() => {
    process.env.S3_BUCKET = "matchwire";
    process.env.S3_ACCESS_KEY_ID = "key";
    process.env.S3_SECRET_ACCESS_KEY = "secret";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.S3_BUCKET;
    delete process.env.S3_ACCESS_KEY_ID;
    delete process.env.S3_SECRET_ACCESS_KEY;
  });

  it("follows continuation tokens until the listing is exhausted, with the time of every file", async () => {
    const seenTokens: (string | undefined)[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation((async (command: {
      input: ListInput;
    }) => {
      seenTokens.push(command.input.ContinuationToken);
      if (command.input.ContinuationToken === undefined) {
        return {
          Contents: [
            { Key: "imports/a", LastModified: FIRST_DAY },
            { Key: "imports/b", LastModified: SECOND_DAY },
          ],
          IsTruncated: true,
          NextContinuationToken: "token-1",
        };
      }
      if (command.input.ContinuationToken === "token-1") {
        return {
          Contents: [{ Key: "imports/c", LastModified: THIRD_DAY }],
          IsTruncated: true,
          NextContinuationToken: "token-2",
        };
      }
      return { Contents: [{ Key: "imports/d" }], IsTruncated: false };
    }) as unknown as typeof S3Client.prototype.send);

    const { files } = await listFiles("imports/");

    expect(files).toEqual([
      { key: "imports/a", lastModified: FIRST_DAY },
      { key: "imports/b", lastModified: SECOND_DAY },
      { key: "imports/c", lastModified: THIRD_DAY },
      { key: "imports/d", lastModified: undefined },
    ]);
    expect(seenTokens).toEqual([undefined, "token-1", "token-2"]);
  });

  it("issues a single request when the first page is not truncated", async () => {
    const send = vi.spyOn(S3Client.prototype, "send").mockImplementation((async (_command: {
      input: ListInput;
    }) => ({
      Contents: [{ Key: "imports/only" }],
      IsTruncated: false,
    })) as unknown as typeof S3Client.prototype.send);

    const { files } = await listFiles("imports/");

    expect(files.map((file) => file.key)).toEqual(["imports/only"]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
