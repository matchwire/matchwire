import { describe, expect, it } from "vitest";
import { isSweptFileKey, runStoredFileSweep, STORED_FILE_SWEEP_TASK } from "./stored-file-sweep";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "11111111-1111-4111-8111-111111111111";
const SOURCE = "33333333-3333-4333-8333-333333333333";

const NOW = new Date("2026-03-10T15:45:00Z");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const before = (ms: number): Date => new Date(NOW.getTime() - ms);

/** A photo key; every one names the same person and a file of its own. */
const photo = (name: string): string => `avatars/${PERSON}/${name}.jpg`;
/** A company document's key; every one names the same organization and a file of its own. */
const companyFile = (name: string): string => `imports/org/${ORG}/${name}.pdf`;

interface World {
  /** Key to the time the store gives for it. */
  files: Record<string, Date | undefined>;
  named?: string[];
  hasPersons?: () => Promise<boolean>;
  readNamed?: (keys: readonly string[]) => Promise<string[]>;
  list?: () => Promise<never>;
  /** Keys whose delete the store refuses. */
  refuses?: Set<string>;
  env?: Record<string, string | undefined>;
  configured?: boolean;
}

function world(options: World) {
  const store = new Map(Object.entries(options.files));
  const lines: string[] = [];
  const reads: number[] = [];
  let listings = 0;
  const run = () =>
    runStoredFileSweep(
      {
        hasPersons: options.hasPersons ?? (async () => true),
        readNamed: async (keys) => {
          reads.push(keys.length);
          if (options.readNamed !== undefined) return options.readNamed(keys);
          return (options.named ?? []).filter((key) => keys.includes(key));
        },
      },
      {
        logger: {
          info: (line) => lines.push(`info ${line}`),
          warn: (line) => lines.push(`warn ${line}`),
        },
        env: options.env ?? { NODE_ENV: "production" },
        storageConfigured: () => options.configured ?? true,
        list: async (prefix) => {
          listings += 1;
          if (options.list !== undefined) return options.list();
          return {
            files: [...store]
              .filter(([key]) => key.startsWith(prefix))
              .map(([key, lastModified]) => ({ key, lastModified })),
          };
        },
        deleteObject: async (key) => {
          if (options.refuses?.has(key)) throw new Error(`the store refused ${key}`);
          store.delete(key);
        },
        now: () => NOW,
      },
    );
  return { run, lines, reads, kept: () => [...store.keys()], listings: () => listings };
}

describe("isSweptFileKey", () => {
  it.each([
    ["a photo", `avatars/${PERSON}/avatar-1a2b3c4d.jpg`],
    ["a document", `imports/${PERSON}/resume-1a2b3c4d.pdf`],
    ["a thumbnail", `imports/${PERSON}/thumbnails/${SOURCE}-1a2b3c4d.png`],
    ["a document under the older key", `imports/${ORG}/${PERSON}/resume-1a2b3c4d.pdf`],
    [
      "a thumbnail under the older key",
      `imports/${ORG}/${PERSON}/thumbnails/${SOURCE}-1a2b3c4d.png`,
    ],
    ["a company's document", `imports/org/${ORG}/${SOURCE}-deck-1a2b3c4d.pdf`],
  ])("judges %s", (_label, key) => {
    expect(isSweptFileKey(key)).toBe(true);
  });

  it.each([
    ["a company's document without an organization", "imports/org/deck-1a2b3c4d.pdf"],
    ["a company's document under no organization's id", "imports/org/not-a-uuid/deck.pdf"],
    ["a company's document with an empty name", `imports/org/${ORG}/`],
    ["a company's document without a name", `imports/org/${ORG}`],
    ["a company's document one folder too deep", `imports/org/${ORG}/${PERSON}/deck.pdf`],
    ["a thumbnail of a company's document", `imports/org/${ORG}/thumbnails/page-1.png`],
    ["a document without a name", `imports/${PERSON}`],
    ["a document with an empty name", `imports/${PERSON}/`],
    ["a thumbnail with an empty name", `imports/${PERSON}/thumbnails/`],
    ["a document under no person", "imports/not-a-uuid/resume.pdf"],
    ["an older document under no person", `imports/${ORG}/not-a-uuid/resume.pdf`],
    ["thumbnails under no person", "imports/thumbnails/page-1.png"],
    ["a document one folder too deep", `imports/${ORG}/${PERSON}/nested/page-1.png`],
    ["a document under three owners", `imports/${ORG}/${PERSON}/${SOURCE}/page-1.png`],
    ["a photo under no person", "avatars/not-a-uuid/avatar.jpg"],
    ["a photo with an empty name", `avatars/${PERSON}/`],
    ["a photo without a name", `avatars/${PERSON}`],
    ["a photo one folder too deep", `avatars/${PERSON}/nested/avatar.jpg`],
    ["a photo under two owners", `avatars/${ORG}/${PERSON}/avatar.jpg`],
    ["a photo's thumbnail", `avatars/${PERSON}/thumbnails/avatar.jpg`],
    ["a file under another prefix", `exports/${PERSON}/file.txt`],
  ])("does not judge %s", (_label, key) => {
    expect(isSweptFileKey(key)).toBe(false);
  });
});

describe("storage:sweep_unnamed_files", () => {
  it.each([
    ["a person's", photo],
    ["a company's", companyFile],
  ])(
    "deletes %s unnamed file only when it was stored more than 24 hours ago",
    async (_whose, file) => {
      const w = world({
        files: {
          [file("over")]: before(DAY_MS + 1),
          [file("exactly")]: before(DAY_MS),
          [file("under")]: before(DAY_MS - 60_000),
          [file("no-time")]: undefined,
          [file("bad-time")]: new Date(Number.NaN),
        },
      });
      await w.run();
      expect(w.kept()).toEqual([file("exactly"), file("under"), file("no-time"), file("bad-time")]);
    },
  );

  it("keeps an old file whose key it cannot judge", async () => {
    const company = "imports/org/deck-1a2b3c4d.pdf";
    const unknown = "avatars/not-a-uuid/avatar.jpg";
    const w = world({
      files: {
        [company]: before(2 * DAY_MS),
        [unknown]: before(2 * DAY_MS),
        [photo("left")]: before(2 * DAY_MS),
      },
    });
    await w.run();
    expect(w.kept()).toEqual([company, unknown]);
  });

  it("deletes nothing when a later group of the database read fails", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 501 }, (_, i) => [photo(`left-${i}`), before(2 * DAY_MS)]),
    );
    let calls = 0;
    const w = world({
      files,
      readNamed: async () => {
        calls += 1;
        if (calls === 2) throw new Error("connection lost");
        return [];
      },
    });
    await expect(w.run()).rejects.toThrow("connection lost");
    expect(w.reads).toEqual([500, 1]);
    expect(w.kept()).toHaveLength(501);
  });

  it("deletes nothing when the store cannot be listed", async () => {
    const w = world({
      files: { [photo("left")]: before(2 * DAY_MS) },
      list: async () => {
        throw new Error("list failed");
      },
    });
    await expect(w.run()).rejects.toThrow("list failed");
    expect(w.kept()).toHaveLength(1);
  });

  it("goes on after a failed delete, and the next run deletes that file", async () => {
    const refuses = new Set([photo("first")]);
    const w = world({
      files: {
        [photo("first")]: before(2 * DAY_MS),
        [photo("second")]: before(2 * DAY_MS),
        [photo("third")]: before(2 * DAY_MS),
      },
      refuses,
    });
    await w.run();
    expect(w.kept()).toEqual([photo("first")]);
    expect(w.lines).toEqual([`warn ${STORED_FILE_SWEEP_TASK} listed=3 deleted=2 failed=1`]);

    refuses.clear();
    await w.run();
    expect(w.kept()).toEqual([]);

    // Nothing is left, so a third run deletes nothing and says nothing.
    await w.run();
    expect(w.lines).toHaveLength(2);
  });

  it("fails when every delete failed, and names no file in the error", async () => {
    const files = { [photo("a")]: before(2 * DAY_MS), [photo("b")]: before(2 * DAY_MS) };
    const w = world({ files, refuses: new Set(Object.keys(files)) });
    const error = await w.run().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toEqual(
      new Error(`${STORED_FILE_SWEEP_TASK} every delete failed: listed=2 deleted=0 failed=2`),
    );
  });

  it("logs counts and never a key, an owner or a file name", async () => {
    const w = world({
      files: {
        [photo("refused")]: before(2 * DAY_MS),
        [photo("left")]: before(2 * DAY_MS),
        [photo("named")]: before(2 * DAY_MS),
        [companyFile("deck")]: before(2 * DAY_MS),
      },
      named: [photo("named")],
      refuses: new Set([photo("refused")]),
    });
    await w.run();
    expect(w.lines).toEqual([`warn ${STORED_FILE_SWEEP_TASK} listed=4 deleted=2 failed=1`]);
    expect(w.lines.join()).not.toMatch(
      new RegExp(`${PERSON}|${ORG}|avatars/|imports/|refused|left|deck|\\.jpg|\\.pdf`),
    );
  });

  it("does nothing on a deployment without storage", async () => {
    const w = world({ files: { [photo("left")]: before(2 * DAY_MS) }, configured: false });
    await w.run();
    expect(w.listings()).toBe(0);
    expect(w.kept()).toHaveLength(1);
    expect(w.lines).toEqual([]);
  });

  it.each([undefined, "development", "test"])(
    "deletes nothing outside production mode (NODE_ENV %s), where checkouts share one bucket",
    async (mode) => {
      const w = world({
        files: { [photo("left")]: before(2 * DAY_MS) },
        env: { NODE_ENV: mode },
      });
      await w.run();
      expect(w.listings()).toBe(0);
      expect(w.kept()).toHaveLength(1);
      expect(w.lines).toEqual([
        `info ${STORED_FILE_SWEEP_TASK} skipped: NODE_ENV is not production`,
      ]);
    },
  );
});
