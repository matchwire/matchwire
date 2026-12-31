import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  MARKET_FLOOR_MIN_ORG_CONVERSATIONS,
  MARKET_FLOOR_MIN_ORGS,
  MARKET_FLOOR_MIN_POINTS,
  MARKET_FLOOR_ORG_SHARE_MAX,
  MARKET_PUBLISH_MONTHS_MAX,
  MARKET_PUBLISH_MONTHS_MIN,
  percentileDisc,
  VRT_MARKET_ORGS,
  VRT_MARKET_REPLY_PLAN,
  VRT_MARKET_REPLY_RECIPIENT_IDS,
  VRT_MARKET_UPPER_BOUNDS,
  VRT_SEARCH_SEEKER_FLOOR_JPY,
  vrtMarketPostings,
  vrtMarketReplyPosting,
  vrtMarketReplyRates,
  vrtMarketReplyThreadId,
} from "./vrt-market-seed.ts";

/**
 * The floor arithmetic behind the market-rate card's seed, pinned on the pure
 * tables so a table edit that would drop the card back to its suppressed
 * sentence fails here, before a harvest on the private side's lane could
 * bake the loss into a baseline diff. The floor literals mirror the values of
 * ADR-0093's seventh assumption, which the market module on the EE side holds
 * and pins. The seed module repeats these limits to avoid importing
 * workspace packages.
 */

test("every currency clears the point, organization and share floors on its own", () => {
  const postings = vrtMarketPostings();
  for (const currency of ["JPY", "USD"] as const) {
    const points = postings.filter((posting) => posting.currency === currency);
    assert.ok(points.length >= MARKET_FLOOR_MIN_POINTS, `${currency} has ${points.length} points`);
    const perOrg = new Map<string, number>();
    for (const posting of points) {
      perOrg.set(posting.organizationId, (perOrg.get(posting.organizationId) ?? 0) + 1);
    }
    assert.ok(
      perOrg.size >= MARKET_FLOOR_MIN_ORGS,
      `${currency} spans ${perOrg.size} organizations`,
    );
    const top = Math.max(...perOrg.values());
    assert.ok(
      top <= points.length * MARKET_FLOOR_ORG_SHARE_MAX,
      `${currency}: one organization holds ${top} of ${points.length} points`,
    );
  }
});

test("the organizations are five distinct fixed ids and every posting belongs to one", () => {
  assert.equal(new Set(VRT_MARKET_ORGS.map((organization) => organization.id)).size, 5);
  const ids = new Set(VRT_MARKET_ORGS.map((organization) => organization.id));
  for (const posting of vrtMarketPostings()) {
    assert.ok(ids.has(posting.organizationId), `${posting.id} has no organization`);
  }
});

test("the posting ids are distinct uuids and the bounds are whole numbers", () => {
  const postings = vrtMarketPostings();
  assert.equal(postings.length, 40);
  assert.equal(new Set(postings.map((posting) => posting.id)).size, postings.length);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;
  for (const posting of postings) {
    assert.match(posting.id, uuid);
    assert.ok(Number.isInteger(posting.min) && posting.min > 0, `${posting.id} min`);
    assert.ok(Number.isInteger(posting.max) && posting.max >= posting.min, `${posting.id} max`);
  }
});

test("every publish backdate keeps the posting inside the lagged window", () => {
  for (const posting of vrtMarketPostings()) {
    assert.ok(Number.isInteger(posting.monthsAgo), `${posting.id} months`);
    assert.ok(
      posting.monthsAgo >= MARKET_PUBLISH_MONTHS_MIN &&
        posting.monthsAgo <= MARKET_PUBLISH_MONTHS_MAX,
      `${posting.id} is published ${posting.monthsAgo} months ago`,
    );
  }
  // The band itself: the window is [now−15mo, now−3mo) and the anchor is at
  // most one day behind now, so 4 clears the lag and 14 stays inside.
  assert.equal(MARKET_PUBLISH_MONTHS_MIN, 4);
  assert.equal(MARKET_PUBLISH_MONTHS_MAX, 14);
});

test("percentile_disc returns the smallest value at the cumulative share", () => {
  // The PostgreSQL definition on a tiny input: 1..4 at 0.5 is 2 (2 of 4 reach
  // the half), at 0.25 is 1, at 0.75 is 3 — never an interpolation.
  assert.equal(percentileDisc([4, 1, 3, 2], 0.5), 2);
  assert.equal(percentileDisc([4, 1, 3, 2], 0.25), 1);
  assert.equal(percentileDisc([4, 1, 3, 2], 0.75), 3);
  assert.equal(percentileDisc([7], 0.5), 7);
});

test("the quartiles the strips print are the readable figures", () => {
  const jpy = VRT_MARKET_UPPER_BOUNDS.JPY;
  assert.equal(percentileDisc(jpy, 0.25), 5_200_000);
  assert.equal(percentileDisc(jpy, 0.5), 7_000_000);
  assert.equal(percentileDisc(jpy, 0.75), 9_000_000);
  const usd = VRT_MARKET_UPPER_BOUNDS.USD;
  assert.equal(percentileDisc(usd, 0.25), 95_000);
  assert.equal(percentileDisc(usd, 0.5), 120_000);
  assert.equal(percentileDisc(usd, 0.75), 150_000);
  // The seeded postings carry exactly these bounds as their data points.
  const postings = vrtMarketPostings();
  for (const currency of ["JPY", "USD"] as const) {
    assert.deepEqual(
      postings.filter((posting) => posting.currency === currency).map((posting) => posting.max),
      [...VRT_MARKET_UPPER_BOUNDS[currency]],
    );
  }
});

test("the search-world seeker's saved JPY floor sits inside the JPY strip", () => {
  // `vrt-seed.ts` saves Mirai Ito's desired salary from this constant; the ▼
  // is drawn on the strip's axis, so it must land between the quartiles.
  assert.ok(percentileDisc(VRT_MARKET_UPPER_BOUNDS.JPY, 0.25) < VRT_SEARCH_SEEKER_FLOOR_JPY);
  assert.ok(VRT_SEARCH_SEEKER_FLOOR_JPY < percentileDisc(VRT_MARKET_UPPER_BOUNDS.JPY, 0.5));
});

test("the reply plan clears the per-organization send floor and the organization floor", () => {
  assert.ok(VRT_MARKET_REPLY_PLAN.length >= MARKET_FLOOR_MIN_ORGS);
  assert.ok(VRT_MARKET_REPLY_RECIPIENT_IDS.length >= MARKET_FLOOR_MIN_ORG_CONVERSATIONS);
  assert.equal(new Set(VRT_MARKET_REPLY_RECIPIENT_IDS).size, VRT_MARKET_REPLY_RECIPIENT_IDS.length);
  for (const row of VRT_MARKET_REPLY_PLAN) {
    assert.equal(row.sendMonthsAgo.length, VRT_MARKET_REPLY_RECIPIENT_IDS.length);
    for (const months of row.sendMonthsAgo) {
      assert.ok(months >= MARKET_PUBLISH_MONTHS_MIN && months <= MARKET_PUBLISH_MONTHS_MAX);
    }
    assert.ok(row.repliers >= 1 && row.repliers <= VRT_MARKET_REPLY_RECIPIENT_IDS.length);
  }
  // Each organization's sends hang on its oldest JPY posting, and every send
  // comes after that posting was published (a scout on an unpublished job is
  // not a shape the product writes).
  for (const row of VRT_MARKET_REPLY_PLAN) {
    const posting = vrtMarketReplyPosting(row.org);
    assert.equal(posting.org, row.org);
    assert.equal(posting.currency, "JPY");
    for (const months of row.sendMonthsAgo) {
      assert.ok(
        months < posting.monthsAgo,
        `organization ${row.org}: a send ${months} months ago precedes its posting (${posting.monthsAgo} months ago)`,
      );
    }
  }
});

test("the reply-rate lower median the tile prints is 40", () => {
  const rates = vrtMarketReplyRates();
  assert.deepEqual(rates, [20, 40, 40, 60, 60]);
  assert.equal(percentileDisc(rates, 0.5), 40);
});

test("the reply thread ids are distinct uuids", () => {
  const ids = new Set<string>();
  for (const row of VRT_MARKET_REPLY_PLAN) {
    for (let recipient = 0; recipient < row.repliers; recipient += 1) {
      ids.add(vrtMarketReplyThreadId(row.org, recipient));
    }
  }
  assert.equal(ids.size, 11);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;
  for (const id of ids) assert.match(id, uuid);
});
