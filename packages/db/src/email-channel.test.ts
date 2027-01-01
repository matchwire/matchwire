import { expect, it } from "vitest";
import { notificationSidesFor } from "./email-channel";

it("a stated side is the only side, and never one the kind does not reach", () => {
  // Both sides receive a cancellation; only staff a pending decision; only candidates a proposal.
  const sides = (["interview_cancelled", "candidacy_advance_pending", "proposal_received"] as const)
    .flatMap((kind) =>
      (["staff", "candidate", null] as const).map((addressedTo) => {
        const { candidate, staff } = notificationSidesFor({ kind, addressedTo });
        return `${kind} ${addressedTo}: ${candidate ? "candidate " : ""}${staff ? "staff" : ""}`;
      }),
    )
    .map((line) => line.trim());
  expect(sides).toEqual([
    "interview_cancelled staff: staff",
    "interview_cancelled candidate: candidate",
    "interview_cancelled null: candidate staff",
    "candidacy_advance_pending staff: staff",
    "candidacy_advance_pending candidate:",
    "candidacy_advance_pending null: staff",
    "proposal_received staff:",
    "proposal_received candidate: candidate",
    "proposal_received null: candidate",
  ]);
});
