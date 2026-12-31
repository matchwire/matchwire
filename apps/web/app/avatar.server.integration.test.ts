import {
  closeDb,
  getPersonAvatarDisplayRef,
  getPersonAvatarRef,
  organizations,
  persons,
  setPersonAvatarDisplayRef,
  setPersonAvatarRef,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  AVATAR_MAX_UPLOAD_BYTES,
  type CandidateProfile,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  loadAvatarView,
  presignAvatarUrl,
  presignCandidateAvatarUrl,
  presignPersonAvatarUrls,
  removeAvatar,
  uploadAvatar,
} from "./avatar.server";

/**
 * Real database, seamed storage (ADR-0056): the storage clients are injected
 * fakes so every arm — swap, replacement reclaim, fail-closed removal, the
 * degrade — is observable without S3.
 */

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
} as CandidateProfile;

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // One organization exists so the world is realistic; nothing candidate-side reads it.
  await t.db.insert(organizations).values({ name: "organization A" });
});

async function seedPerson() {
  return first(await t.db.insert(persons).values({ name: "Test Person", resume }).returning());
}

/** A minimal real PNG header the sniffer accepts. */
function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

function fakeStorage() {
  const uploads: Array<{ key: string; contentType: string | undefined }> = [];
  const deleted: string[] = [];
  return {
    uploads,
    deleted,
    deps: {
      storageConfigured: () => true,
      rateLimit: async () => true,
      upload: async (key: string, _body: unknown, contentType?: string) => {
        uploads.push({ key, contentType });
        // Mirror the real client: a random suffix lands before the extension.
        return { key: key.replace(/\.(\w+)$/, "-1a2b3c4d.$1") };
      },
      deleteObject: async (key: string) => {
        deleted.push(key);
      },
      presignUrl: async (key: string, expiresInSeconds?: number) =>
        `https://signed.example/${key}?ttl=${expiresInSeconds}`,
    },
  };
}

const file = (bytes: Uint8Array, size = bytes.byteLength) => ({ size, bytes });

describe("uploadAvatar", () => {
  it("stores the SUFFIXED returned key as avatar_ref with the sniffed content type", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    const result = await uploadAvatar(person.id, file(pngBytes(512, 512)), storage.deps);
    expect(result).toEqual({ ok: true });
    expect(storage.uploads).toEqual([
      { key: `avatars/${person.id}/avatar.png`, contentType: "image/png" },
    ]);
    expect(await getPersonAvatarRef(t.db, person.id)).toBe(
      `avatars/${person.id}/avatar-1a2b3c4d.png`,
    );
  });

  it("replacing swaps the ref and best-effort-deletes the previous object", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    await uploadAvatar(person.id, file(pngBytes(512, 512)), storage.deps);
    const firstKey = await getPersonAvatarRef(t.db, person.id);
    // Second upload gets a distinct key from the fake via a different ext path.
    const second = await uploadAvatar(person.id, file(pngBytes(256, 256)), {
      ...storage.deps,
      upload: async (key: string) => ({ key: key.replace(/\.(\w+)$/, "-99887766.$1") }),
    });
    expect(second).toEqual({ ok: true });
    expect(await getPersonAvatarRef(t.db, person.id)).toBe(
      `avatars/${person.id}/avatar-99887766.png`,
    );
    expect(storage.deleted).toEqual([firstKey]);
  });

  it("replacing best-effort-deletes the previous display raster along with the previous original", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    await uploadAvatar(person.id, file(pngBytes(512, 512)), storage.deps);
    const firstKey = await getPersonAvatarRef(t.db, person.id);
    if (firstKey === null) throw new Error("fixture lost its first key");
    // The render worker settled a raster for the first original.
    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: firstKey,
      displayRef: displayKey,
    });

    const second = await uploadAvatar(person.id, file(pngBytes(256, 256)), {
      ...storage.deps,
      upload: async (key: string) => ({ key: key.replace(/\.(\w+)$/, "-99887766.$1") }),
    });
    expect(second).toEqual({ ok: true });
    // Both replaced objects reclaimed; the display column cleared with the
    // swap (the employer chip is back to initials until the new render).
    expect(storage.deleted.sort()).toEqual([firstKey, displayKey].sort());
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBeNull();
  });

  it("a failing previous-object delete does not surface — the swap already committed", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    await uploadAvatar(person.id, file(pngBytes(512, 512)), storage.deps);
    const result = await uploadAvatar(person.id, file(pngBytes(256, 256)), {
      ...storage.deps,
      upload: async (key: string) => ({ key: key.replace(/\.(\w+)$/, "-99887766.$1") }),
      deleteObject: async () => {
        throw new Error("s3 down");
      },
    });
    expect(result).toEqual({ ok: true });
    expect(await getPersonAvatarRef(t.db, person.id)).toBe(
      `avatars/${person.id}/avatar-99887766.png`,
    );
  });

  it.each([
    [
      "a declared size over the ceiling",
      () => file(pngBytes(512, 512), AVATAR_MAX_UPLOAD_BYTES + 1),
      "file_too_large",
    ],
    [
      "actual bytes over the ceiling",
      () => file(new Uint8Array(AVATAR_MAX_UPLOAD_BYTES + 1)),
      "file_too_large",
    ],
    [
      "a masquerading non-image (magic mismatch)",
      () => file(new TextEncoder().encode("<svg onload=alert(1)>")),
      "unsupported_format",
    ],
    ["header dimensions over 2048", () => file(pngBytes(4096, 100)), "image_dimensions"],
  ] as const)("refuses %s with zero writes", async (_name, make, error) => {
    const person = await seedPerson();
    const storage = fakeStorage();
    const result = await uploadAvatar(person.id, make(), storage.deps);
    expect(result).toEqual({ ok: false, error });
    expect(storage.uploads).toEqual([]);
    expect(await getPersonAvatarRef(t.db, person.id)).toBeNull();
  });

  it("refuses when rate limited, before any storage traffic", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    const result = await uploadAvatar(person.id, file(pngBytes(512, 512)), {
      ...storage.deps,
      rateLimit: async () => false,
    });
    expect(result).toEqual({ ok: false, error: "rate_limited" });
    expect(storage.uploads).toEqual([]);
  });

  it("refuses without storage, with zero writes", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    const result = await uploadAvatar(person.id, file(pngBytes(512, 512)), {
      ...storage.deps,
      storageConfigured: () => false,
    });
    expect(result).toEqual({ ok: false, error: "storage_unconfigured" });
    expect(await getPersonAvatarRef(t.db, person.id)).toBeNull();
  });

  it("a failing upload answers upload_failed and leaves the ref untouched", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    const result = await uploadAvatar(person.id, file(pngBytes(512, 512)), {
      ...storage.deps,
      upload: async () => {
        throw new Error("s3 down");
      },
    });
    expect(result).toEqual({ ok: false, error: "upload_failed" });
    expect(await getPersonAvatarRef(t.db, person.id)).toBeNull();
  });
});

describe("removeAvatar", () => {
  it("deletes the object FIRST, then clears the ref", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    const storage = fakeStorage();
    const result = await removeAvatar(person.id, storage.deps);
    expect(result).toEqual({ ok: true });
    expect(storage.deleted).toEqual([key]);
    expect(await getPersonAvatarRef(t.db, person.id)).toBeNull();
  });

  it("deletes the display raster FIRST, then the original, then clears both refs", async () => {
    const person = await seedPerson();
    const originalKey = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: originalKey });
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: originalKey,
      displayRef: displayKey,
    });
    const storage = fakeStorage();
    const result = await removeAvatar(person.id, storage.deps);
    expect(result).toEqual({ ok: true });
    // Order is the invariant: a surviving display ref must never name a
    // deleted object while its original still stands.
    expect(storage.deleted).toEqual([displayKey, originalKey]);
    expect(await getPersonAvatarRef(t.db, person.id)).toBeNull();
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBeNull();
  });

  it("a failed object delete retains the ref (retryable, never a silent orphan)", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    const result = await removeAvatar(person.id, {
      ...fakeStorage().deps,
      deleteObject: async () => {
        throw new Error("s3 down");
      },
    });
    expect(result).toEqual({ ok: false, error: "object_delete_failed" });
    expect(await getPersonAvatarRef(t.db, person.id)).toBe(key);
  });

  it("a failed DISPLAY delete retains BOTH refs and touches no further object", async () => {
    const person = await seedPerson();
    const originalKey = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: originalKey });
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: originalKey,
      displayRef: displayKey,
    });
    const attempted: string[] = [];
    const result = await removeAvatar(person.id, {
      ...fakeStorage().deps,
      deleteObject: async (deleteKey: string) => {
        attempted.push(deleteKey);
        throw new Error("s3 down");
      },
    });
    expect(result).toEqual({ ok: false, error: "object_delete_failed" });
    // Display first — the failure stops the sequence before the original.
    expect(attempted).toEqual([displayKey]);
    expect(await getPersonAvatarRef(t.db, person.id)).toBe(originalKey);
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBe(displayKey);
  });

  it("refuses with a ref but no storage (fail-closed), retaining the ref", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    const result = await removeAvatar(person.id, {
      ...fakeStorage().deps,
      storageConfigured: () => false,
    });
    expect(result).toEqual({ ok: false, error: "storage_unconfigured" });
    expect(await getPersonAvatarRef(t.db, person.id)).toBe(key);
  });

  it("is idempotent without an avatar", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    expect(await removeAvatar(person.id, storage.deps)).toEqual({ ok: true });
    expect(storage.deleted).toEqual([]);
  });
});

describe("loadAvatarView / presignAvatarUrl", () => {
  it("presigns only with a ref AND configured storage", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    expect(await loadAvatarView(person.id, storage.deps)).toEqual({
      url: null,
      storageConfigured: true,
    });
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    expect(await presignAvatarUrl(person.id, storage.deps)).toBe(
      `https://signed.example/${key}?ttl=3600`,
    );
  });

  it("answers null + the degrade flag without storage, never touching the presigner", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    const view = await loadAvatarView(person.id, {
      storageConfigured: () => false,
      presignUrl: async () => {
        throw new Error("must not presign");
      },
    });
    expect(view).toEqual({ url: null, storageConfigured: false });
  });
});

describe("presignCandidateAvatarUrl (the employer read, ADR-0158)", () => {
  it("presigns ONLY the display raster: an original alone answers null (client bytes never reach an employer)", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    const originalKey = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: originalKey });
    // Original present, raster not yet rendered → initials (null), and the
    // presigner is never handed the original's key.
    expect(
      await presignCandidateAvatarUrl(person.id, {
        ...storage.deps,
        presignUrl: async (key: string) => {
          throw new Error(`must not presign ${key}`);
        },
      }),
    ).toBeNull();

    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: originalKey,
      displayRef: displayKey,
    });
    expect(await presignCandidateAvatarUrl(person.id, storage.deps)).toBe(
      `https://signed.example/${displayKey}?ttl=3600`,
    );
  });

  it("answers null without storage, never touching the presigner", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: key,
      displayRef: `avatars/${person.id}/display-2b3c4d5e.jpg`,
    });
    expect(
      await presignCandidateAvatarUrl(person.id, {
        storageConfigured: () => false,
        presignUrl: async () => {
          throw new Error("must not presign");
        },
      }),
    ).toBeNull();
  });

  it("answers null for a missing person (no existence oracle)", async () => {
    await seedPerson();
    const storage = fakeStorage();
    expect(
      await presignCandidateAvatarUrl("00000000-0000-4000-8000-00000000dead", storage.deps),
    ).toBeNull();
  });
});

describe("presignPersonAvatarUrls (the staff-chip batch read)", () => {
  it("per id: the display raster's URL / null for an original-only person / null for no ref — an ORIGINAL's key never reaches the presigner (AC7)", async () => {
    // Three people: raster rendered / original only (render pending) / bare.
    const rendered = await seedPerson();
    const originalOnly = await seedPerson();
    const bare = await seedPerson();
    const renderedOriginal = `avatars/${rendered.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: rendered.id, avatarRef: renderedOriginal });
    const displayKey = `avatars/${rendered.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarDisplayRef(t.db, {
      personId: rendered.id,
      expectedSourceRef: renderedOriginal,
      displayRef: displayKey,
    });
    const pendingOriginal = `avatars/${originalOnly.id}/avatar-9f8e7d6c.jpg`;
    await setPersonAvatarRef(t.db, { personId: originalOnly.id, avatarRef: pendingOriginal });

    const urls = await presignPersonAvatarUrls(
      [rendered.id, originalOnly.id, bare.id, "00000000-0000-4000-8000-00000000dead"],
      {
        ...fakeStorage().deps,
        // The disclosure pin: presigning ANY original is the failure this
        // guard exists for — display keys are the only accepted input.
        presignUrl: async (key: string, expiresInSeconds?: number) => {
          if (key !== displayKey) throw new Error(`must not presign ${key}`);
          return `https://signed.example/${key}?ttl=${expiresInSeconds}`;
        },
      },
    );
    expect(urls).toEqual(
      new Map([
        [rendered.id, `https://signed.example/${displayKey}?ttl=3600`],
        [originalOnly.id, null],
        [bare.id, null],
        ["00000000-0000-4000-8000-00000000dead", null],
      ]),
    );
  });

  it("answers all-null without storage, never touching the presigner", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: key,
      displayRef: `avatars/${person.id}/display-2b3c4d5e.jpg`,
    });
    const urls = await presignPersonAvatarUrls([person.id], {
      storageConfigured: () => false,
      presignUrl: async () => {
        throw new Error("must not presign");
      },
    });
    expect(urls).toEqual(new Map([[person.id, null]]));
  });

  it("dedupes repeated ids into one entry and answers an empty map for empty input", async () => {
    const person = await seedPerson();
    const storage = fakeStorage();
    expect(await presignPersonAvatarUrls([person.id, person.id], storage.deps)).toEqual(
      new Map([[person.id, null]]),
    );
    expect(await presignPersonAvatarUrls([], storage.deps)).toEqual(new Map());
  });
});
