import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { hash } from "@matchwire/evals/quality-artifacts";
import { URL_MAX_LENGTH } from "@matchwire/schema";
import {
  findPrOwners,
  recordPrEvidence,
  PR_BODY_MAX_LENGTH,
  prProgressSchema,
} from "./testing/quality-pr-evidence";

test("review: imported PR and checkpoint owner URLs share the existing URL ceiling", () => {
  const occurrence = randomUUID();
  let owner = "https://github.com/test/repo/pull/".padEnd(URL_MAX_LENGTH, "1");
  const get = (endpoint: string) =>
    endpoint.includes("/pulls?")
      ? [{ number: 1, body: `quality-occurrence:${occurrence}`, html_url: owner }]
      : [];
  expect(findPrOwners("test/repo", occurrence, undefined, get)).toEqual([owner]);
  expect(prProgressSchema.shape.owner.safeParse(owner).success).toBe(true);
  owner += "1";
  expect(() => findPrOwners("test/repo", occurrence, undefined, get)).toThrow();
  expect(prProgressSchema.shape.owner.safeParse(owner).success).toBe(false);
});

test("AC3/4: an existing PR receives one minimal report, recovers lost success and never acknowledges originals", async () => {
  const directory = mkdtempSync(join(tmpdir(), "quality-pr-"));
  try {
    const owner = "https://github.com/test/repo/pull/12";
    const finding = {
      version: 1 as const,
      occurrence: randomUUID(),
      repository: "test/repo",
      originalDigest: hash(Buffer.from("original")),
      sourceSha: "a".repeat(40),
      mainSha: "b".repeat(40),
      expected: "\u0000".repeat(2048),
      actual: "\u0000".repeat(2048),
      cause: {
        identity: hash(Buffer.from("cause")),
        contract: "job-owned",
        path: "path.ts",
        rationale: "\u0000".repeat(2048),
      },
      frequency: { violations: 2, attempts: 2 },
    };
    const prComments = Array.from({ length: 100 }, (_, id) => ({
      id: id + 1,
      body: "other report",
    }));
    let postCount = 0,
      visible = true;
    const get = (endpoint: string) =>
      endpoint.includes("/pulls/")
        ? { number: 12, state: "open", html_url: owner }
        : endpoint.endsWith("page=1")
          ? prComments.slice(0, 100)
          : visible
            ? prComments.slice(100)
            : [];
    const post = (_endpoint: string, body: { body: string }) => {
      postCount++;
      prComments.push({ id: 101, body: body.body });
      throw new Error("response lost");
    };
    let published = "";
    const checkpoint = () => {
      const name = readdirSync(directory).find((n) => n.startsWith("pr-"));
      if (!name) throw new Error("missing-intent");
      published = readFileSync(join(directory, name), "utf8");
      throw new Error("publication-capacity");
    };
    await expect(
      recordPrEvidence("test/repo", owner, finding, directory, get, post, checkpoint),
    ).rejects.toThrow("publication-capacity");
    expect(postCount).toBe(0);
    expect(JSON.parse(published).sent).toBe("unknown");
    // A new independent operation exercises transport loss; the refused intent is never reset.
    finding.occurrence = randomUUID();
    await expect(
      recordPrEvidence("test/repo", owner, finding, directory, get, post),
    ).rejects.toThrow("response lost");
    visible = false;
    await expect(
      recordPrEvidence("test/repo", owner, finding, directory, get, post),
    ).rejects.toThrow("response-unknown");
    expect(postCount).toBe(1);
    visible = true;
    expect(
      await recordPrEvidence("test/repo", owner, finding, directory, get, post),
    ).toBeUndefined();
    expect(postCount).toBe(1);
    expect(prComments[100]?.body).toContain("does not acknowledge");
    expect(prComments[100]!.body.length).toBeGreaterThan(32 * 1024);
    await expect(
      recordPrEvidence("other/repo", owner, finding, directory, get, post),
    ).rejects.toThrow("scope-mismatch");
    expect(postCount).toBe(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("AC3: another occurrence finds the cause previously recorded on a later PR comment page", () => {
  const identity = hash(Buffer.from("cause")),
    url = "https://github.com/test/repo/pull/12";
  const get = (endpoint: string) =>
    endpoint.includes("/pulls?")
      ? [{ number: 12, body: `quality-occurrence:${randomUUID()}`, html_url: url }]
      : endpoint.endsWith("page=1")
        ? Array.from({ length: 100 }, (_, id) => ({ id: id + 1, body: "other" }))
        : [{ id: 101, body: `quality-cause:${identity}` }];
  expect(findPrOwners("test/repo", randomUUID(), identity, get)).toEqual([url]);
});

test.each(["description", "comment"])(
  "review: %s evidence accepts the body boundary and refuses oversize before ownership",
  (surface) => {
    const occurrence = randomUUID(),
      marker = `quality-occurrence:${occurrence}`;
    let body = marker.padEnd(PR_BODY_MAX_LENGTH, "x");
    const owner = "https://github.com/test/repo/pull/12";
    const get = (endpoint: string) =>
      endpoint.includes("/pulls?")
        ? [{ number: 12, body: surface === "description" ? body : null, html_url: owner }]
        : surface === "comment"
          ? [{ id: 1, body }]
          : [];
    expect(findPrOwners("test/repo", occurrence, undefined, get)).toEqual([owner]);
    body += "x";
    expect(() => findPrOwners("test/repo", occurrence, undefined, get)).toThrow();
  },
);
