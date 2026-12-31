import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "vitest";
import { z } from "zod";
import { hash } from "./quality-artifacts";
import { TrackerQualityWriter, findingSchema, type WriterPort } from "./quality-writer";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const directory = () => {
  const root = mkdtempSync(join(tmpdir(), "quality-port-"));
  roots.push(root);
  return root;
};
const original = Buffer.from('{"synthetic":true}');
const finding = () =>
  findingSchema.parse({
    version: 1,
    occurrence: randomUUID(),
    repository: "test/repo",
    originalDigest: hash(original),
    sourceSha: "a".repeat(40),
    mainSha: "b".repeat(40),
    expected: "saved",
    actual: "changed",
    cause: {
      identity: hash(Buffer.from("cause")),
      contract: "persist",
      path: "packages/schema/src/example.ts",
      rationale: "saved value differs",
    },
    frequency: { violations: 1, attempts: 1 },
  });
const scope = z.strictObject({ repository: z.string(), queue: z.string() });
const snapshot = z.strictObject({
  title: z.string(),
  status: z.string(),
  foreign: z.string().nullable(),
});
const issue = z.strictObject({
  key: z.string(),
  description: z.string(),
  observed: snapshot,
  originals: z.array(z.strictObject({ id: z.string(), title: z.string() })),
});
const step = z.enum(["unexecuted", "unknown", "acknowledged"]);
const progress = z.strictObject({
  version: z.literal(1),
  backend: z.literal("memory"),
  operation: z.string(),
  finding: findingSchema,
  scope,
  owner: z.string().nullable(),
  observed: snapshot.nullable(),
  create: step,
  comment: step,
  commentId: z.string().nullable(),
  prepare: step,
  preparedReference: z.string().nullable(),
  publish: step,
  originalReference: z.string().nullable(),
  originalDigest: z.string(),
  bytes: z.number(),
  final: z.boolean(),
  pending: z.string().nullable(),
});
type Complete = {
  state: "complete";
  owner: string;
  digest: string;
  operation: string;
  original: { backend: string; reference: string };
};
function memory() {
  const dir = directory(),
    rows: z.infer<typeof issue>[] = [],
    comments: { id: string; body: string }[] = [];
  const lose = new Set<string>(),
    counts = { create: 0, comment: 0, publish: 0 };
  let bytes: Buffer = Buffer.alloc(0),
    damage = false;
  const response = <T>(kind: string, value: T): T => {
    if (lose.delete(kind)) throw Error("lost");
    return structuredClone(value);
  };
  const port: WriterPort<
    z.infer<typeof scope>,
    z.infer<typeof snapshot>,
    z.infer<typeof issue>,
    Complete
  > = {
    backend: "memory",
    repository: "test/repo",
    decode: (value) => progress.parse(value),
    encode: (value) => progress.parse(value),
    operationFor: (scope, finding) =>
      hash(
        Buffer.from(
          JSON.stringify({
            backend: "memory",
            scope,
            occurrence: finding.occurrence,
            digest: finding.originalDigest,
          }),
        ),
      ),
    scope: async () => ({ repository: "test/repo", queue: "bugs" }),
    issues: async () => rows.map((row) => issue.parse(row)),
    read: async (key) => issue.parse(rows.find((row) => row.key === key)),
    id: (row) => row.key,
    snapshot: (row) => row.observed,
    originals: (row) => row.originals,
    createdMatches: (row, title, report) =>
      row.observed.title === title &&
      row.description === report &&
      row.observed.status === "ready" &&
      row.observed.foreign === null,
    create: async (_scope, title, description) => {
      counts.create++;
      rows.push({
        key: "ticket/1",
        description,
        observed: { title, status: "ready", foreign: null },
        originals: [],
      });
      return response("create", "ticket/1");
    },
    comments: async () => structuredClone(comments),
    comment: async (_owner, body) => {
      counts.comment++;
      comments.push({ id: "report/1", body });
      return response("comment", "report/1");
    },
    sameReport: (a, b) => a === b,
    prepareOriginal: async (_owner, _occurrence, original) => ({
      reference: "blob:staged",
      transfer: async () => {
        bytes = original;
      },
    }),
    publishOriginal: async (_owner, _ref, title) => {
      counts.publish++;
      rows[0]?.originals.push({ id: "blob:committed", title });
      return response("publish", "blob:committed");
    },
    verifyOriginal: async (reference, title, size, digest) => {
      if (
        reference !== "blob:committed" ||
        rows[0]?.originals[0]?.title !== title ||
        bytes.length !== size ||
        hash(damage ? Buffer.from("bad") : bytes) !== digest
      )
        throw Error("unverified");
    },
    verifyRelations: async (_issue, _owner, observed) => {
      if (!isDeepStrictEqual(observed, rows[0]?.observed)) throw Error("foreign");
    },
    originalReport: (reference) => `Verified blob: ${reference}`,
    complete: (owner, reference, digest, operation) => ({
      state: "complete",
      owner,
      digest,
      operation,
      original: { backend: "memory", reference },
    }),
    reason: () => undefined,
  };
  return {
    port,
    dir,
    rows,
    counts,
    lose,
    damage: () => {
      damage = true;
    },
    writer: () => new TrackerQualityWriter(port, dir),
  };
}
test.each(["create", "comment", "publish"])(
  "the common driver recovers lost %s with non-UUID owners and blob references",
  async (stage) => {
    const f = memory(),
      input = finding();
    f.lose.add(stage);
    expect((await f.writer().run(input, original)).state).toBe("pending");
    expect(await f.writer().inspect(input.occurrence)).toEqual({
      state: "ready",
      owners: ["ticket/1"],
    });
    expect(await f.writer().run(input, original)).toMatchObject({
      state: "complete",
      owner: "ticket/1",
      original: { backend: "memory", reference: "blob:committed" },
    });
    expect(f.counts).toEqual({ create: 1, comment: 1, publish: 1 });
  },
);
test.each(["backend", "scope", "repository"])(
  "a restored %s mismatch is pending before mutation",
  async (field) => {
    const f = memory(),
      input = finding();
    f.lose.add("create");
    await f.writer().run(input, original);
    const path = join(f.dir, readdirSync(f.dir).find((name) => name.startsWith("writer-")) ?? "");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (field === "backend") saved.backend = "another";
    else if (field === "scope") saved.scope.queue = "another";
    else saved.scope.repository = "another/repo";
    writeFileSync(path, JSON.stringify(saved));
    expect((await f.writer().run(input, original)).state).toBe("pending");
    expect(f.counts).toEqual({ create: 1, comment: 0, publish: 0 });
  },
);

test.each(["create", "publish", "comment"])(
  "read-only recovery checkpoints lost %s without new effects",
  async (stage) => {
    const f = memory(),
      input = finding();
    expect(await f.writer().recover(input, original)).toEqual({ state: "absent" });
    f.lose.add(stage);
    await f.writer().run(input, original);
    const counts = { ...f.counts };
    const result = await f.writer().recover(input, original);
    expect(result.state).toBe(stage === "comment" ? "complete" : "pending");
    expect(f.counts).toEqual(counts);
    const file = join(f.dir, readdirSync(f.dir).find((n) => n.startsWith("writer-"))!);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      finding: input,
      create: "acknowledged",
      comment: stage === "comment" ? "acknowledged" : "unexecuted",
    });
    expect(
      (
        await f
          .writer()
          .run(
            { ...input, mainSha: "c".repeat(40), frequency: { attempts: 2, violations: 1 } },
            original,
          )
      ).state,
    ).toBe("complete");
    expect(f.counts).toEqual({ create: 1, publish: 1, comment: 1 });
    expect(JSON.parse(readFileSync(file, "utf8")).finding).toEqual(input);
  },
);

test.each(["identity", "contract", "path", "sourceSha"])(
  "new %s cannot continue a different saved intent",
  async (field) => {
    const f = memory(),
      input = finding();
    f.lose.add("create");
    await f.writer().run(input, original);
    const current = structuredClone(input);
    if (field === "sourceSha") current.sourceSha = "c".repeat(40);
    else
      Object.assign(current.cause, {
        [field]: field === "identity" ? hash(Buffer.from("other")) : "other",
      });
    expect((await f.writer().run(current, original)).state).toBe("pending");
    expect(f.counts).toEqual({ create: 1, publish: 0, comment: 0 });
  },
);
test("a corrupt original and a changed foreign snapshot never produce a complete receipt", async () => {
  const f = memory(),
    input = finding();
  f.damage();
  expect((await f.writer().run(input, original)).state).toBe("pending");
  expect(f.counts.comment).toBe(0);
  const row = f.rows[0];
  if (!row) throw Error("missing");
  row.observed.foreign = "other actor";
  expect(await f.writer().run(input, original)).toMatchObject({
    state: "pending",
    reason: "foreign-owner-change",
  });
});

test("known native original identity cannot be replaced by the same digest", async () => {
  const f = memory(),
    input = finding();
  expect((await f.writer().run(input, original)).state).toBe("complete");
  const retained = f.rows[0]?.originals[0];
  if (!retained) throw Error("missing original");
  retained.id = "blob:replacement";
  expect(await f.writer().run(input, original)).toMatchObject({
    state: "pending",
    reason: "original-identity-changed",
  });
  expect(f.counts).toEqual({ create: 1, comment: 1, publish: 1 });
});
