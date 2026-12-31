import type { CandidateProfile } from "@matchwire/schema";
import {
  RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS,
  STRING_SHORT_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  getPersonAvatarDisplayRef,
  getPersonAvatarDisplayRefsByIds,
  getPersonAvatarRef,
  getPersonAvatarRefs,
  setPersonAvatarDisplayRef,
  setPersonAvatarRef,
} from "./candidate-profile";
import { persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
} as CandidateProfile;

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
});

async function seedPerson() {
  return first(await t.db.insert(persons).values({ name: "Test Person", resume }).returning());
}

async function renderJobs(): Promise<
  Array<{ payload: Record<string, unknown>; max_attempts: number; key: string | null }>
> {
  const result = await t.db.execute(
    sql`SELECT p.payload, j.max_attempts, j.key FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'person_avatar:render_display'
        ORDER BY p.id`,
  );
  return result.rows as Array<{
    payload: Record<string, unknown>;
    max_attempts: number;
    key: string | null;
  }>;
}

describe("setPersonAvatarRef / getPersonAvatarRef", () => {
  it("stores a ref and returns BOTH previous keys on every swap, without touching resume", async () => {
    const person = await seedPerson();
    expect(person.avatarRef).toBeNull();
    expect(person.avatarDisplayRef).toBeNull();

    const firstKey = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    const firstSwap = await setPersonAvatarRef(t.db, {
      personId: person.id,
      avatarRef: firstKey,
    });
    expect(firstSwap).toEqual({ previousRef: null, previousDisplayRef: null });
    expect(await getPersonAvatarRef(t.db, person.id)).toBe(firstKey);

    // A settled display raster rides the NEXT swap's return (atomic
    // two-object reclamation) and its column clears in the same transaction.
    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: firstKey,
      displayRef: displayKey,
    });

    const secondKey = `avatars/${person.id}/avatar-9f8e7d6c.png`;
    const secondSwap = await setPersonAvatarRef(t.db, {
      personId: person.id,
      avatarRef: secondKey,
    });
    // The swap's return IS the reclamation contract: exactly the replaced keys.
    expect(secondSwap).toEqual({ previousRef: firstKey, previousDisplayRef: displayKey });

    const [updated] = await t.db.select().from(persons).where(eq(persons.id, person.id));
    expect(updated?.avatarRef).toBe(secondKey);
    // The display raster never outlives the original it derives from.
    expect(updated?.avatarDisplayRef).toBeNull();
    // SETTING write — the profile contract is untouched.
    expect(updated?.resume).toEqual(resume);
  });

  it("a non-null swap enqueues ONE render job in the same transaction, jobKey-merged across rapid swaps", async () => {
    const person = await seedPerson();
    const firstKey = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: firstKey });

    let jobs = await renderJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload).toEqual({ personId: person.id });
    expect(jobs[0]?.max_attempts).toBe(RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS);
    expect(jobs[0]?.key).toBe(`person_avatar:render_display:${person.id}`);

    // A rapid re-upload replaces the pending row instead of stacking a second.
    const secondKey = `avatars/${person.id}/avatar-9f8e7d6c.png`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: secondKey });
    jobs = await renderJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload).toEqual({ personId: person.id });
  });

  it("null clears both columns back to the initials chip, returns the cleared keys, and enqueues nothing", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: key,
      displayRef: displayKey,
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const cleared = await setPersonAvatarRef(t.db, {
      personId: person.id,
      avatarRef: null,
    });
    expect(cleared).toEqual({ previousRef: key, previousDisplayRef: displayKey });
    expect(await getPersonAvatarRef(t.db, person.id)).toBeNull();
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBeNull();
    // Removal renders nothing — there is no source to derive from.
    expect(await renderJobs()).toEqual([]);

    // Clearing when already clear is a no-op swap returning nulls.
    const again = await setPersonAvatarRef(t.db, {
      personId: person.id,
      avatarRef: null,
    });
    expect(again).toEqual({ previousRef: null, previousDisplayRef: null });
  });

  it("refuses an out-of-bounds ref at the boundary (zero writes)", async () => {
    const person = await seedPerson();
    for (const invalid of ["", "a".repeat(STRING_SHORT_MAX_LENGTH + 1)]) {
      await expect(
        setPersonAvatarRef(t.db, { personId: person.id, avatarRef: invalid }),
      ).rejects.toThrow(ZodError);
    }
    expect(await getPersonAvatarRef(t.db, person.id)).toBeNull();
  });

  it("an invisible person (nonexistent / non-UUID) refuses with one indistinguishable error", async () => {
    await seedPerson();
    await expect(
      setPersonAvatarRef(t.db, {
        personId: "00000000-0000-4000-8000-00000000dead",
        avatarRef: "avatars/00000000-0000-4000-8000-00000000dead/avatar-ab.jpg",
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      setPersonAvatarRef(t.db, { personId: "not-a-uuid", avatarRef: null }),
    ).rejects.toThrow(RangeError);
    // Reads answer null for unset and missing alike (no existence oracle).
    expect(await getPersonAvatarRef(t.db, "00000000-0000-4000-8000-00000000dead")).toBeNull();
    expect(await getPersonAvatarRef(t.db, "not-a-uuid")).toBeNull();
  });
});

describe("setPersonAvatarDisplayRef", () => {
  it("settles the raster when the original still matches, returning the replaced display key", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });

    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    const settled = await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: key,
      displayRef: displayKey,
    });
    expect(settled).toEqual({ stale: false, previousDisplayRef: null });
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBe(displayKey);

    // A re-settle for the SAME original replaces and returns the old raster key.
    const displayKey2 = `avatars/${person.id}/display-3c4d5e6f.jpg`;
    const resettled = await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: key,
      displayRef: displayKey2,
    });
    expect(resettled).toEqual({ stale: false, previousDisplayRef: displayKey });
  });

  it("answers stale and writes NOTHING when the original moved mid-render", async () => {
    const person = await seedPerson();
    const oldKey = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    const newKey = `avatars/${person.id}/avatar-9f8e7d6c.png`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: newKey });

    const settled = await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: oldKey,
      displayRef: `avatars/${person.id}/display-2b3c4d5e.jpg`,
    });
    expect(settled).toEqual({ stale: true });
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBeNull();
  });

  it("refuses a missing person with the same indistinguishable error as the swap", async () => {
    await seedPerson();
    await expect(
      setPersonAvatarDisplayRef(t.db, {
        personId: "00000000-0000-4000-8000-00000000dead",
        expectedSourceRef: "avatars/00000000-0000-4000-8000-00000000dead/avatar-ab.jpg",
        displayRef: "avatars/00000000-0000-4000-8000-00000000dead/display-cd.jpg",
      }),
    ).rejects.toThrow(RangeError);
  });

  it("refuses out-of-bounds keys at the boundary (zero writes)", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    await expect(
      setPersonAvatarDisplayRef(t.db, {
        personId: person.id,
        expectedSourceRef: key,
        displayRef: "",
      }),
    ).rejects.toThrow(ZodError);
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBeNull();
  });
});

describe("getPersonAvatarRefs / getPersonAvatarDisplayRef", () => {
  it("the claim read answers both columns in one row, null for a missing person", async () => {
    const person = await seedPerson();
    expect(await getPersonAvatarRefs(t.db, person.id)).toEqual({
      avatarRef: null,
      avatarDisplayRef: null,
    });

    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    expect(await getPersonAvatarRefs(t.db, person.id)).toEqual({
      avatarRef: key,
      avatarDisplayRef: null,
    });

    expect(await getPersonAvatarRefs(t.db, "00000000-0000-4000-8000-00000000dead")).toBeNull();
    expect(await getPersonAvatarRefs(t.db, "not-a-uuid")).toBeNull();
  });

  it("the employer read answers ONLY the display column — an original alone stays null", async () => {
    const person = await seedPerson();
    const key = `avatars/${person.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: key });
    // Original present, raster not yet rendered: the employer face sees nothing.
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBeNull();

    const displayKey = `avatars/${person.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarDisplayRef(t.db, {
      personId: person.id,
      expectedSourceRef: key,
      displayRef: displayKey,
    });
    expect(await getPersonAvatarDisplayRef(t.db, person.id)).toBe(displayKey);

    // Unset and missing alike (no existence oracle), matching the original read.
    expect(
      await getPersonAvatarDisplayRef(t.db, "00000000-0000-4000-8000-00000000dead"),
    ).toBeNull();
    expect(await getPersonAvatarDisplayRef(t.db, "not-a-uuid")).toBeNull();
  });

  it("the batch read answers ONLY the display column per id — originals never leak, unknown ids drop out", async () => {
    // Three people: display raster rendered / original only / nothing.
    const rendered = await seedPerson();
    const originalOnly = await seedPerson();
    const bare = await seedPerson();
    const renderedKey = `avatars/${rendered.id}/avatar-1a2b3c4d.jpg`;
    await setPersonAvatarRef(t.db, { personId: rendered.id, avatarRef: renderedKey });
    const displayKey = `avatars/${rendered.id}/display-2b3c4d5e.jpg`;
    await setPersonAvatarDisplayRef(t.db, {
      personId: rendered.id,
      expectedSourceRef: renderedKey,
      displayRef: displayKey,
    });
    await setPersonAvatarRef(t.db, {
      personId: originalOnly.id,
      avatarRef: `avatars/${originalOnly.id}/avatar-9f8e7d6c.jpg`,
    });

    const refs = await getPersonAvatarDisplayRefsByIds(t.db, [
      rendered.id,
      originalOnly.id,
      bare.id,
      "00000000-0000-4000-8000-00000000dead",
    ]);
    // The one map: the rendered raster's key, null for a pending render AND
    // for no avatar, and no entry at all for an unknown id — no value in the
    // map is ever an `avatar_ref` original.
    expect(refs).toEqual(
      new Map([
        [rendered.id, displayKey],
        [originalOnly.id, null],
        [bare.id, null],
      ]),
    );

    // Bounds: empty input touches nothing; over-bound input refuses.
    expect(await getPersonAvatarDisplayRefsByIds(t.db, [])).toEqual(new Map());
    await expect(
      getPersonAvatarDisplayRefsByIds(
        t.db,
        Array.from(
          { length: 501 },
          (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        ),
      ),
    ).rejects.toThrow(RangeError);
  });
});
