import type { CredentialRealm } from "@matchwire/db";
import { type ToolContext, ToolRefusedError } from "./tool";

/**
 * The arm guard for the tools whose FACE is chosen by an input field rather
 * than by the tool (ADR-0171).
 *
 * Almost every tool serves one face, and the registration loop keeps the other
 * realm from ever seeing its name. The tools that fork on their input differ:
 * `express_interest` and `annotate_interest` pick their face from `direction`,
 * and `match` picks it from which of `personId` / `jobId` was passed. Each has
 * a real arm on either face, so the tool stays registered for both realms and
 * the separation moves in here: an arm serves the credential of its own realm
 * and refuses the other, both ways. `search` is registered for both realms too
 * but has ONE arm — the job-posting chunks both faces read as the market — so
 * it has no fork to bring here.
 *
 * This refuses an INPUT, never a name. The tool is listed, the name resolves,
 * and the refusal names the arm — nothing here reads stored data, so it cannot
 * become an oracle for rows the caller could not otherwise see. The
 * registration loop remains the only place a name disappears.
 *
 * Both directions follow from who acts. The employer arms write an interest
 * row AS the organization (`job_to_person`) and discover candidates for its
 * own job (`jobId`), neither of which is a candidate's to do. The candidate
 * arms are the person's own verb, the person's own mark and the market ranked
 * for the person, and a company's AI does nothing its staff member cannot do
 * (`docs/product-canon.md` §2).
 *
 * Which realm may ask is this gate's question alone. WHOM an unbound key may
 * name on the employer arm of the interest tools is `resolveActorAndPair`'s
 * (`interest-tools.ts`), directly beneath this guard's call: a member of the
 * caller's own roster, the rule the employer-realm staff-actor tools declare
 * as `binding: "ifBoundElseMember"`.
 */
export function assertRealmServesArm(ctx: ToolContext, arm: CredentialRealm): void {
  if (ctx.credential.realm !== arm) {
    throw new ToolRefusedError(`these arguments ask for the ${arm} side of the tool`, {
      code: "forbidden",
      reason: "realm_arm_mismatch",
    });
  }
}
