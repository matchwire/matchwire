// The deploy-preview exclusion rule (docs/decisions/0007), implemented once and
// shared by the merge gate and the PR watcher so the two can never drift.
//
// Callers pass an OPAQUE CONTEXT NAME, never a payload: the gate reads REST's
// `status.context` off the combined status, the watcher reads the GraphQL
// rollup's `StatusContext.context`. Unlike the supersession rule
// (`supersede-cancelled.mjs`), whose callers can only reach keys of
// unequal fidelity, both payloads spell this one string identically — so the
// weaker-key caveat that rule carries has no counterpart here, and neither
// caller may soften the match to compensate for a shape it does not have.
//
// What a caller DOES with a preview stays its own: the gate drops it from the
// combined-status roll-up, the watcher from the rows that feed `check FAILED`
// and the automerge-stall detector. What is shared is which contexts are
// previews and how the match is made — the two things that forked before.

/**
 * Railway's pull-request preview deploy is the commit-status producer
 * besides the approval (`claude-approved`), writing one context per service under the dev
 * project's name (ADR-0007). The prefix IS that project's boundary:
 * `matchwire-prod - backend` and `matchwire-dev-backend` fall outside it and
 * stay judged.
 */
export const DEPLOY_PREVIEW_PREFIX = "matchwire-dev - ";

/**
 * True for a deploy-preview context — the ones EXCLUDED from the merge
 * decision. Anchored at the start and case-sensitive on purpose: `includes`
 * would swallow `deploy (matchwire-dev - web)` and a case-folded compare would
 * swallow `Matchwire-dev - web`, and both of those are unknown producers that
 * must keep blocking. A non-string context is no context at all: it is not a
 * preview, so it stays judged, which is the fail-closed direction.
 *
 * @param {unknown} context The status context name, exactly as the caller's
 *   payload spells it.
 */
export const isDeployPreview = (context) =>
  typeof context === "string" && context.startsWith(DEPLOY_PREVIEW_PREFIX);
