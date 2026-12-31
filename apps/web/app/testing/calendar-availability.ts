import { availabilitySlots } from "@matchwire/db";
import { first, type TestDb } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

// Read every saved slot directly so the clock cannot move the fixture outside a loader's window.
export function checkCalendarAvailability(
  database: () => TestDb,
  session: () => Promise<{ cookie: string; personId: string }>,
  runAction: (cookie: string, fields: Record<string, string>) => Promise<unknown>,
) {
  async function setup() {
    const { cookie, personId } = await session();
    const post = (fields: Record<string, string>) =>
      runAction(cookie, { _action: "add-slots", timeZone: "America/New_York", ...fields });
    const saved = () =>
      database()
        .db.select({
          id: availabilitySlots.id,
          startsAt: availabilitySlots.startsAt,
          endsAt: availabilitySlots.endsAt,
        })
        .from(availabilitySlots)
        .where(eq(availabilitySlots.personId, personId))
        .orderBy(availabilitySlots.startsAt);
    return { post, saved };
  }

  const gap = { date: "2027-03-14", start: "02:30", end: "03:30" };
  const sundays = { repeat: "1", weekdays: "0", until: "2027-03-21" };

  it("refuses a skipped hour on the date the person drew, even with repeat enabled", async () => {
    const { post, saved } = await setup();
    for (const fields of [gap, { ...gap, ...sundays }]) {
      expect(await post(fields)).toMatchObject({
        init: { status: 400 },
        data: { error: expect.any(String) },
      });
      expect(await saved()).toEqual([]);
    }
  });

  it("saves only the two valid Sundays and keeps the original slot when a move ends in the gap", async () => {
    const { post, saved } = await setup();
    expect(await post({ ...gap, ...sundays, date: "2027-03-07" })).toMatchObject({
      ok: true,
      addedCount: 2,
    });
    const before = await saved();
    expect(
      before.map(({ startsAt, endsAt }) => [startsAt.toISOString(), endsAt.toISOString()]),
    ).toEqual([
      ["2027-03-07T07:30:00.000Z", "2027-03-07T08:30:00.000Z"],
      ["2027-03-21T06:30:00.000Z", "2027-03-21T07:30:00.000Z"],
    ]);
    expect(
      await post({
        ...gap,
        _action: "move-slot",
        slotId: first(before).id,
        start: "00:30",
        end: "02:30",
      }),
    ).toMatchObject({ init: { status: 400 } });
    expect(await saved()).toEqual(before);
  });

  it("keeps valid endpoints across the clock change and at the next midnight", async () => {
    const { post, saved } = await setup();
    for (const fields of [
      { ...gap, start: "01:30" },
      { ...gap, start: "23:00", end: "24:00" },
      { ...gap, date: "2027-03-15" },
    ]) {
      expect(await post(fields)).toMatchObject({ ok: true, addedCount: 1 });
    }
    expect(
      (await saved()).map(({ startsAt, endsAt }) => [startsAt.toISOString(), endsAt.toISOString()]),
    ).toEqual([
      ["2027-03-14T06:30:00.000Z", "2027-03-14T07:30:00.000Z"],
      ["2027-03-15T03:00:00.000Z", "2027-03-15T04:00:00.000Z"],
      ["2027-03-15T06:30:00.000Z", "2027-03-15T07:30:00.000Z"],
    ]);
  });

  it("rejects a trailing comma before writing and saves only Mondays for an explicit Monday", async () => {
    const { post, saved } = await setup();
    const monday = {
      date: "2027-03-08",
      start: "10:00",
      end: "11:00",
      repeat: "1",
      until: "2027-03-15",
    };
    expect(await post({ ...monday, weekdays: "1," })).toMatchObject({ init: { status: 400 } });
    expect(await saved()).toEqual([]);
    expect(await post({ ...monday, weekdays: "1" })).toMatchObject({ ok: true, addedCount: 2 });
    expect((await saved()).map(({ startsAt }) => startsAt.toISOString())).toEqual([
      "2027-03-08T15:00:00.000Z",
      "2027-03-15T14:00:00.000Z",
    ]);
  });
}
