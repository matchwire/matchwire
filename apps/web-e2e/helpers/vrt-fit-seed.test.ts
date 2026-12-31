import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  FIT_JUDGMENT_VERDICTS,
  foldFitReading,
  JOB_CRITERIA_MAX,
  JOB_CRITERION_KINDS,
  JOB_CRITERION_TEXT_MAX,
  jobBriefCriteriaPayloadSchema,
  jobFitReportPayloadSchema,
} from "@matchwire/schema";
import {
  VRT_FIND_CRITERIA_PAYLOAD,
  VRT_FIND_FIT_BRIEF_VERSION,
  VRT_FIND_FIT_GENERATED_AT,
  VRT_FIND_FIT_PAYLOAD,
} from "./vrt-fit-seed.ts";

/**
 * The shape of the find world's criteria list, pinned on the tables: which
 * row shapes the baselines hold is decided by these lengths, verdicts and
 * evidence seats, so an edit that would drop a shape — or leave the face on
 * its pending sentence — fails here, before a harvest could bake the loss into
 * a baseline diff.
 */

const { criteria } = VRT_FIND_CRITERIA_PAYLOAD;
const { judgments } = VRT_FIND_FIT_PAYLOAD;

test("both payloads are what their owning modules accept", () => {
  assert.deepEqual(
    jobBriefCriteriaPayloadSchema.parse(VRT_FIND_CRITERIA_PAYLOAD),
    VRT_FIND_CRITERIA_PAYLOAD,
  );
  assert.deepEqual(jobFitReportPayloadSchema.parse(VRT_FIND_FIT_PAYLOAD), VRT_FIND_FIT_PAYLOAD);
});

test("the list is full: eight criteria, both kinds", () => {
  assert.equal(criteria.length, 8);
  assert.equal(criteria.length, JOB_CRITERIA_MAX);
  assert.deepEqual(
    [...new Set(criteria.map((criterion) => criterion.kind))].sort(),
    [...JOB_CRITERION_KINDS].sort(),
  );
});

test("the texts are English and their lengths are the row shapes' set", () => {
  assert.deepEqual(
    criteria.map((criterion) => criterion.text.length).sort((a, b) => a - b),
    [7, 21, 28, 36, 37, 50, 79, 200],
  );
  assert.equal(
    Math.max(...criteria.map((criterion) => criterion.text.length)),
    JOB_CRITERION_TEXT_MAX,
  );
  for (const criterion of criteria) {
    // A code point is one UTF-16 unit here, so `length` is the character count.
    assert.equal([...criterion.text].length, criterion.text.length, criterion.id);
    assert.match(criterion.text, /^[A-Za-z ,.-]+$/, criterion.id);
  }
});

test("every verdict is drawn, with and without an evidence sentence", () => {
  const count = (verdict: (typeof FIT_JUDGMENT_VERDICTS)[number]): number =>
    judgments.filter((judgment) => judgment.verdict === verdict).length;
  assert.deepEqual(
    [...new Set(judgments.map((judgment) => judgment.verdict))].sort(),
    [...FIT_JUDGMENT_VERDICTS].sort(),
  );
  // The band shows “3 supporting, 5 to confirm”.
  assert.deepEqual([count("supports"), count("against"), count("unknown")], [3, 2, 3]);
  assert.equal(criteria.filter((criterion) => criterion.kind === "decline").length, 2);
  assert.ok(judgments.some((judgment) => judgment.evidence === null));
  // One evidence sentence long enough to wrap at every width, the rest short.
  const lengths = judgments.flatMap((judgment) =>
    judgment.evidence === null ? [] : [judgment.evidence.text.length],
  );
  assert.equal(lengths.length, 5);
  assert.equal(lengths.filter((length) => length > 100).length, 1);
});

test("each criterion is judged once, and no judgment names a missing criterion", () => {
  assert.deepEqual(
    judgments.map((judgment) => judgment.criterionId).sort(),
    criteria.map((criterion) => criterion.id).sort(),
  );
});

test("the stored reading is the fold's answer", () => {
  assert.equal(VRT_FIND_FIT_PAYLOAD.reading, foldFitReading(judgments));
});

test("the report is stored at the anonymous stage, against the seeded brief version", () => {
  assert.equal(VRT_FIND_FIT_PAYLOAD.disclosureLevel, "anonymous");
  assert.equal(VRT_FIND_FIT_PAYLOAD.briefVersion, VRT_FIND_FIT_BRIEF_VERSION);
  assert.equal(VRT_FIND_FIT_BRIEF_VERSION, 1);
  assert.equal(VRT_FIND_FIT_PAYLOAD.profileVersion, null);
});

test("the generation instant is fixed and falls on one calendar day in UTC and in Japan", () => {
  // clock-free: the pinned generation instant itself — a run-time value here would put a moving date on the baselines.
  assert.equal(VRT_FIND_FIT_GENERATED_AT, "2026-01-20T12:00:00+09:00");
  const instant = new Date(VRT_FIND_FIT_GENERATED_AT);
  const day = (timeZone: string): string =>
    new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(instant);
  assert.equal(day("UTC"), day("Asia/Tokyo"));
});
