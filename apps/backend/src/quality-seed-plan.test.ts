import { QUALITY_STAGES, WORLD_VARIANTS } from "@matchwire/evals/quality-purposes";
import { expect, it } from "vitest";
import { seededUntested } from "./testing/quality-seed-plan";

const BASE = "publication matching-index disclosure interview";
const CHAT = "candidate-interest employer-proposal opening-message";
const UNREACHED =
  "webhook-tls webhook-name-resolution smtp-tls-auth sms-provider push-delivery message-digest worker-listen-concurrency";

it("R5: each state's unexamined stages are read without a world, in the order its record lists them", () => {
  expect(Object.fromEntries(WORLD_VARIANTS.map((v) => [v, seededUntested(v).join(" ")]))).toEqual({
    new: `${BASE} notification-delivery`,
    proposal: `${BASE} notification-delivery candidate-interest employer-proposal`,
    chat: `${BASE} notification-delivery ${CHAT}`,
    "disclosure-open": `${BASE} notification-delivery disclosure-setting ${CHAT}`,
    "slot-proposed": `${BASE} notification-delivery ${CHAT} slot-proposal`,
    "post-interview": `${BASE} notification-delivery ${CHAT} slot-proposal slot-response slot-confirmation interview-verdict`,
    "delivery-open": `${BASE} ${UNREACHED} ${CHAT} slot-proposal seed-delivery`,
    "material-shared": `${BASE} notification-delivery ${CHAT} material-registration material-share material-import`,
  });
  for (const variant of WORLD_VARIANTS) {
    const untested = seededUntested(variant);
    expect(new Set(untested).size).toBe(untested.length);
    expect(untested.filter((stage) => !QUALITY_STAGES.includes(stage))).toEqual([]);
  }
});
