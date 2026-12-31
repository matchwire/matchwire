import { strict as assert } from "node:assert";
import { test } from "node:test";
import { nearestOffPercent, readsOf, rulerLength, type Utterance } from "./timeline.ts";

const said = (...lengths: number[]): Utterance[] => {
  let start = 0;
  return lengths.map((ms) => {
    const utterance = { start, end: start + Math.abs(ms), ms: Math.abs(ms), cut: ms < 0 };
    start += Math.abs(ms);
    return utterance;
  });
};

// A paid-edition saved-toast run of 2026-12-11: the focus handed back, one
// sentence, then the button's usage hint. The single ruler measured then was
// 2,670ms, and 2,512ms is 5.9% short of it.
const run = said(5258, 2512, 5268);

test("one wobbling measurement among three does not change a run's count", () => {
  assert.equal(readsOf(run, 2670), 0);
  for (const measured of [
    [2670, 2520, 2531],
    [2520, 2670, 2531],
    [2531, 2520, 9999],
    [1, 2520, 2531],
  ]) {
    assert.equal(readsOf(run, rulerLength(measured)), 1, measured.join(","));
  }
});

test("a run with no sentence reads zero times, and one with it twice reads twice", () => {
  const ruler = rulerLength([2520, 2531, 2670]);
  assert.equal(readsOf(said(5258, 5268), ruler), 0);
  assert.equal(readsOf(said(5258, 2512, 2518, 5268), ruler), 2);
  // A sentence cut short by the next phrase is not a reading.
  assert.equal(readsOf(said(5258, -2512, 5268), ruler), 0);
});

test("a ruler with a saying missing or unspoken measures nothing", () => {
  assert.equal(rulerLength([2520, 2531]), 0);
  assert.equal(rulerLength([2520, 0, 2531]), 0);
  assert.equal(readsOf(run, rulerLength([2520, 0, 2531])), 0);
});

test("the nearest utterance is recorded as its distance from the ruler", () => {
  assert.equal(nearestOffPercent(run, 2670), -5.9);
  assert.equal(nearestOffPercent(said(-2512), 2670), null);
  assert.equal(nearestOffPercent(run, 0), null);
});
