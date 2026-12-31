import assert from "node:assert/strict";
import { test } from "node:test";
import { type VrtInterval, vrtCandidateSlotScene, vrtDayHead } from "./vrt-clock.ts";

/**
 * The candidate slot scene on every kind of run day — browser-free and
 * database-free, so the days the lane has not lived through yet are judged
 * here rather than on the morning they arrive.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;

/** A JST wall-clock instant, built from numbers so no date literal can age. */
const jst = (year: number, month: number, day: number, ms = 0) =>
  new Date(Date.UTC(year, month - 1, day) - JST + ms);

/** The JST calendar day an instant falls in, as a day count. */
const jstDay = (instant: Date) => Math.floor((instant.getTime() + JST) / DAY);
/** Minutes past JST midnight. */
const jstMinute = (instant: Date) => ((((instant.getTime() + JST) % DAY) + DAY) % DAY) / MINUTE;
/** Days since this week's Monday, in JST (1970-01-01 was a Thursday). */
const sinceMonday = (instant: Date) => (((jstDay(instant) + 3) % 7) + 7) % 7;

/** The instants of one run day a seed can start at: both edges, noon, and the UTC day edge inside it. */
const INSTANTS_OF_A_DAY = [0, 9 * HOUR - 1000, 9 * HOUR, 12 * HOUR, DAY - 1000] as const;

/**
 * Every run day from the first baseline of this scene through the end of
 * 2028: all seven weekdays many times over, every month end, a leap day and
 * two year ends.
 */
function runDays(): Date[] {
  const days: Date[] = [];
  for (let day = jst(2026, 11, 21); day < jst(2029, 1, 1); day = new Date(day.getTime() + DAY)) {
    days.push(day);
  }
  return days;
}

const inside = (inner: VrtInterval, outer: VrtInterval) =>
  inner.startsAt >= outer.startsAt && inner.endsAt <= outer.endsAt;

test("the run days walked include every weekday, month ends, a leap day and the year ends", () => {
  const days = runDays();
  assert.equal(days.length, 772);
  assert.deepEqual([...new Set(days.map(sinceMonday))].sort(), [0, 1, 2, 3, 4, 5, 6]);
  const walked = new Set(days.map((day) => day.getTime()));
  for (const [year, month, day] of [
    [2026, 11, 30],
    [2026, 12, 20],
    [2026, 12, 31],
    [2027, 1, 1],
    [2027, 1, 31],
    [2027, 2, 28],
    [2028, 2, 29],
    [2028, 12, 31],
  ] as const) {
    assert.ok(walked.has(jst(year, month, day).getTime()), `${year}/${month}/${day} is not walked`);
  }
});

test("whenever the seed starts, both proposals are still ahead when it writes them", () => {
  for (const day of runDays()) {
    for (const offset of INSTANTS_OF_A_DAY) {
      const now = new Date(day.getTime() + offset);
      const { proposals } = vrtCandidateSlotScene(vrtDayHead(now));
      // `proposeInterviewSlot` refuses a start that is not after the server's
      // own clock. A setup that crosses JST midnight is rebuilt from a fresh
      // clock, so the write happens within a day of `now` — ten days short of
      // the nearest proposal.
      for (const proposal of proposals) {
        assert.ok(
          proposal.startsAt.getTime() - now.getTime() > 10 * DAY,
          `${now.toISOString()}: a proposal starts ${proposal.startsAt.toISOString()}`,
        );
      }
    }
  }
});

test("the scene sits 11 and 12 days after the run day at fixed JST times, whatever instant of the day it is read at", () => {
  for (const day of runDays()) {
    for (const offset of INSTANTS_OF_A_DAY) {
      const now = new Date(day.getTime() + offset);
      const { proposals, availability } = vrtCandidateSlotScene(vrtDayHead(now));
      assert.deepEqual(
        [...proposals, ...availability].map(({ startsAt, endsAt }) => [
          jstDay(startsAt) - jstDay(now),
          jstMinute(startsAt),
          jstDay(endsAt) - jstDay(now),
          jstMinute(endsAt),
        ]),
        [
          [11, 12 * 60, 11, 13 * 60],
          [12, 12 * 60 + 30, 12, 13 * 60 + 30],
          [11, 12 * 60, 11, 13 * 60],
          [12, 12 * 60, 12, 14 * 60],
        ],
        now.toISOString(),
      );
    }
  }
});

test("each proposal lies inside its availability window", () => {
  for (const day of runDays()) {
    const { proposals, availability } = vrtCandidateSlotScene(day);
    assert.ok(inside(proposals[0], availability[0]), day.toISOString());
    assert.ok(inside(proposals[1], availability[1]), day.toISOString());
  }
});

test("the first proposal is beyond the week grid's first window on every weekday", () => {
  // The calendar opens on this week's Monday and draws seven days, or, on a
  // narrow screen, opens on the run day and draws three, so its first window
  // ends at most eight days after this week's Monday. A block inside that
  // window lands on a column that depends on the run's weekday, which no
  // baseline can hold.
  for (const day of runDays()) {
    const { proposals, availability } = vrtCandidateSlotScene(day);
    const monday = jstDay(day) - sinceMonday(day);
    for (const { startsAt } of [...proposals, ...availability]) {
      assert.ok(jstDay(startsAt) - monday >= 11, day.toISOString());
    }
  }
});
