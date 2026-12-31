import { describe, expect, it } from "vitest";
import {
  classifyIndexNowStatus,
  INDEXNOW_ENDPOINT,
  INDEXNOW_HOST_KEY_CASES,
  INDEXNOW_KEY_CASES,
  INDEXNOW_MAX_URLS,
  INDEXNOW_RETIRED_KEY_FILE_PATH,
  INDEXNOW_STATUS_CASES,
  indexNowKeyFilePath,
  indexNowSubmission,
  isIndexNowHostKey,
  isIndexNowKey,
} from "./indexnow";

const origin = "https://jobs.example.com";
const key = "indexnow-key-for-tests-0001";
const url = (path: string) => `${origin}${path}`;

describe("IndexNow's wire rules (AC18)", () => {
  it("names the protocol's endpoint, and the retired fixed file no key is served at", () => {
    expect(INDEXNOW_ENDPOINT).toBe("https://api.indexnow.org/indexnow");
    expect(INDEXNOW_RETIRED_KEY_FILE_PATH).toBe("/indexnow-key.txt");
    expect(indexNowKeyFilePath("indexnow-key")).toBe(INDEXNOW_RETIRED_KEY_FILE_PATH);
    expect(isIndexNowHostKey("indexnow-key")).toBe(false);
  });

  it.each(INDEXNOW_KEY_CASES)("reads %j as a key: %s", (value, valid) => {
    expect(isIndexNowKey(value)).toBe(valid);
  });

  it.each(INDEXNOW_STATUS_CASES)("reads HTTP %i as %s", (status, answer) => {
    expect(classifyIndexNowStatus(status)).toBe(answer);
  });

  it("builds one submission of the host's own URLs, keyed and pointed at the key's own file", () => {
    const urls = [url("/public/jobs/1"), url("/public/jobs/2")];
    expect(indexNowSubmission({ origin, key, urls })).toEqual({
      host: "jobs.example.com",
      key,
      keyLocation: `https://jobs.example.com/${key}.txt`,
      urlList: urls,
    });
    expect(
      indexNowSubmission({ origin: "https://jobs.example.com:8443", key, urls: [] }),
    ).toBeNull();
    const withPort = "https://jobs.example.com:8443";
    expect(indexNowSubmission({ origin: withPort, key, urls: [`${withPort}/a`] })).toMatchObject({
      host: "jobs.example.com:8443",
      keyLocation: `${withPort}/${key}.txt`,
    });
  });

  it.each([
    ["another host", [url("/a"), "https://evil.example/a"]],
    ["a subdomain", ["https://www.jobs.example.com/a"]],
    ["another port", ["https://jobs.example.com:8443/a"]],
    ["http", ["http://jobs.example.com/a"]],
    ["embedded credentials", ["https://user:pw@jobs.example.com/a"]],
    ["a relative URL", ["/public/jobs/1"]],
    ["no URL", []],
    ["too many URLs", Array.from({ length: INDEXNOW_MAX_URLS + 1 }, (_, n) => url(`/${n}`))],
  ])("refuses the whole submission for %s", (_, urls) => {
    expect(indexNowSubmission({ origin, key, urls })).toBeNull();
  });

  it.each([
    ["a malformed key", { origin, key: "short" }],
    ["an http origin", { origin: "http://jobs.example.com", key }],
    ["an origin with a path", { origin: "https://jobs.example.com/app", key }],
    ["an origin with a trailing slash", { origin: "https://jobs.example.com/", key }],
    ["no origin", { origin: "", key }],
  ])("refuses %s", (_, input) => {
    expect(indexNowSubmission({ ...input, urls: [url("/a")] })).toBeNull();
  });

  it.each(INDEXNOW_HOST_KEY_CASES)("reads %j as a key a host may serve: %s", (value, valid) => {
    expect(isIndexNowHostKey(value)).toBe(valid);
  });

  it("keeps the fixed file's stem out of the host keys, and nothing else the protocol takes", () => {
    expect(isIndexNowKey("indexnow-key")).toBe(true);
    expect(isIndexNowHostKey("indexnow-key")).toBe(false);
    for (const [value, valid] of INDEXNOW_KEY_CASES) {
      expect(isIndexNowHostKey(value)).toBe(valid);
    }
    expect(INDEXNOW_HOST_KEY_CASES.filter(([, valid]) => !valid).map(([value]) => value)).toContain(
      "indexnow-key",
    );
  });

  it("names a key's file after the key, at the root", () => {
    expect(indexNowKeyFilePath(key)).toBe(`/${key}.txt`);
    expect(indexNowKeyFilePath("a1b2c3d4")).toBe("/a1b2c3d4.txt");
  });

  it("never points a submission at the retired fixed file, whatever the key", () => {
    const urls = [url("/public/jobs/1")];
    // The retired file's stem is a key to the protocol and no key a host may
    // serve: a submission keyed with it would name the retired file, so there
    // is none.
    expect(indexNowSubmission({ origin, key: "indexnow-key", urls })).toBeNull();
    expect(indexNowSubmission({ origin, key: "short", urls })).toBeNull();
    for (const [value, valid] of INDEXNOW_HOST_KEY_CASES) {
      const built = indexNowSubmission({ origin, key: value as string, urls });
      expect(built === null).toBe(!valid);
      if (built === null) continue;
      expect(built.keyLocation).toBe(`${origin}/${built.key}.txt`);
      expect(built.keyLocation).not.toBe(`${origin}${INDEXNOW_RETIRED_KEY_FILE_PATH}`);
    }
  });

  it("takes the protocol's limit and no more", () => {
    const urls = Array.from({ length: INDEXNOW_MAX_URLS }, (_, n) => url(`/${n}`));
    expect(indexNowSubmission({ origin, key, urls })?.urlList).toHaveLength(10_000);
  });
});
