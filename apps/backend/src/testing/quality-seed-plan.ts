// The moves each starting state's seeding makes, and the stages a world of that state
// leaves unexamined. Names only: reading them builds no world and starts no process.
import type { QualityStage, WorldVariant } from "@matchwire/evals/quality-purposes";

/** One HTTP move of a variant's seeding, named by the stage it leaves untested. */
export type SeedStep = Extract<
  QualityStage,
  | "disclosure-setting"
  | "candidate-interest"
  | "employer-proposal"
  | "opening-message"
  | "slot-proposal"
  | "slot-response"
  | "slot-confirmation"
  | "interview-verdict"
  | "material-registration"
  | "material-share"
>;
/** What a delivery world's loopback sinks and on-demand worker never exercise. */
export const DELIVERY_UNREACHED = [
  "webhook-tls",
  "webhook-name-resolution",
  "smtp-tls-auth",
  "sms-provider",
  "push-delivery",
  "message-digest",
  "worker-listen-concurrency",
] as const satisfies readonly QualityStage[];
const CHAT_PLAN = ["candidate-interest", "employer-proposal", "opening-message"] as const;
/**
 * Every state's seeding moves, in order. A state with no entry does not type-check, and a
 * world whose moves differ from its entry fails during `seed`.
 */
export const SEED_PLAN: Record<WorldVariant, readonly SeedStep[]> = {
  new: [],
  proposal: ["candidate-interest", "employer-proposal"],
  chat: CHAT_PLAN,
  "disclosure-open": ["disclosure-setting", ...CHAT_PLAN],
  "slot-proposed": [...CHAT_PLAN, "slot-proposal"],
  "post-interview": [
    ...CHAT_PLAN,
    "slot-proposal",
    "slot-response",
    "slot-confirmation",
    "interview-verdict",
  ],
  "delivery-open": [...CHAT_PLAN, "slot-proposal"],
  "material-shared": [...CHAT_PLAN, "material-registration", "material-share"],
};
/**
 * How many tool calls a state's seeding sends, read from its plan: one per move, and the
 * one read that finds the thread.
 */
export const seededToolCalls = (variant: WorldVariant) =>
  SEED_PLAN[variant].length === 0 ? 0 : SEED_PLAN[variant].length + 1;
/** The one state that owns sinks and a delivery worker. */
export const ownsDelivery = (variant: WorldVariant) => variant === "delivery-open";

/**
 * The stages a world of this state leaves unexamined, in the order its record lists them:
 * what no party world exercises, then the state's own seeding moves, then what those
 * moves queued and the world itself delivered. A world that ends its seeding with any
 * other list fails, so this is what every record of the state starts from.
 */
export function seededUntested(variant: WorldVariant): QualityStage[] {
  const plan = SEED_PLAN[variant];
  return [
    "publication",
    "matching-index",
    "disclosure",
    "interview",
    ...(ownsDelivery(variant) ? DELIVERY_UNREACHED : (["notification-delivery"] as const)),
    ...plan,
    // A registered document queued an import, and no world runs a worker for it.
    ...(plan.includes("material-registration") ? (["material-import"] as const) : []),
    // A delivery world delivers its own seeding's notices before any recorded operation.
    ...(ownsDelivery(variant) && plan.length > 0 ? (["seed-delivery"] as const) : []),
  ];
}
