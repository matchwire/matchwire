import type { CallerContext, DisclosureContext, ViewerContext } from "@matchwire/schema";
import { ToolRefusedError } from "./tool";

/**
 * Share this check with the edition's REST handlers by accepting the caller context
 * directly. Candidates have no organization (ADR-0070). Registration (ADR-0171) and
 * `assertRealmServesArm` in `realm-arm.ts` restrict who can reach the employer arm.
 * Its reads still require an organization. An absent organization here indicates a
 * server bug. Report an internal error so callers cannot mistake it for a missing grant.
 */
export function employerViewer(caller: CallerContext): ViewerContext {
  const { organizationId, viewerToken } = caller;
  if (organizationId === undefined) {
    throw new ToolRefusedError(
      "this read is scoped to an organization's own records, and the caller resolved without one",
      { code: "internal" },
    );
  }
  return { organizationId, viewerToken };
}

/**
 * The OTHER arm of the same choke, for the handful of seams whose CANDIDATE
 * arm provably ignores the organization: state it when the caller has one,
 * and state `null` — never a guess — when they do not. `getJobPosting`,
 * `recordInterest`, and `search` all take `DisclosureContext | null` for
 * exactly this reason, each having documented which of its arms reads the
 * value at all.
 *
 * Named, and a sibling of {@link employerViewer}, so the two claims stay
 * distinguishable in a diff: `employerViewer` says "this read is the
 * employer's, and a caller without an organization is a bug"; this says "this
 * read serves both faces, and the callee's own viewer discriminant decides
 * whether the organization matters". A bare `ctx.viewer.organizationId ?? null`
 * would say neither, which is why it does not appear at any call site.
 */
export function callerOrganization(caller: CallerContext): DisclosureContext | null {
  const { organizationId } = caller;
  return organizationId === undefined ? null : { organizationId };
}
