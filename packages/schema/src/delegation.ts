import { z } from "zod";

/**
 * Only the coordinator needs delegation to answer an interview proposal within registered
 * availability. One fixed subject per person needs no subject column. A person's session
 * already authorizes direct decisions, and a connected agent uses the person's OAuth
 * scopes. Keep the verb vocabulary additive. The database stores text and relies on
 * `delegationVerbSchema` for validation.
 */
export const DELEGATION_VERBS = ["slots"] as const;

export const delegationVerbSchema = z
  .enum(DELEGATION_VERBS)
  .describe(
    'The one delegation: "slots" — answering proposed interview slots inside the registered availability.',
  );
export type DelegationVerb = (typeof DELEGATION_VERBS)[number];

/**
 * The patrol digest's default look-back window: a FIRST call with no
 * cursor reads consumptions from this far before the call. Single source — it
 * exists only to bound the "patrol from nothing" case; steady-state patrols
 * carry the previous call's cursor and never touch the window. Sized for a
 * daily patrol with generous slack against missed days.
 */
export const PATROL_DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
