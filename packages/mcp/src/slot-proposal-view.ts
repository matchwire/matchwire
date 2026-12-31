import type { SlotProposalOverlap } from "@matchwire/db";
import type { SlotProposalOutput } from "@matchwire/schema";

/**
 * The wire projection of the slot-proposal overlap: the three
 * keys and ISO instants, exactly what the two employer reads carry. The
 * db read already holds the disclosure line (the intersection only); this
 * projection adds nothing and passes nothing else through.
 */
export function toSlotProposal(overlap: SlotProposalOverlap): SlotProposalOutput {
  return {
    basis: overlap.basis,
    basisNames: overlap.basisNames,
    overlap: overlap.overlap.map((interval) => ({
      startsAt: interval.startsAt.toISOString(),
      endsAt: interval.endsAt.toISOString(),
    })),
  };
}
