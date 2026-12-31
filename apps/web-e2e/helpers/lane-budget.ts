// Give the development server enough time to compile routes during a submission and
// revalidation. CI uses the production bundle, so it should still detect slower requests.

/** How many times longer the dev lane may take than the production lane. */
export const DEV_LANE_BUDGET_FACTOR = 3;

/**
 * The lane's budget for one timeout, from its production value: unchanged on
 * the production bundle, `DEV_LANE_BUDGET_FACTOR` times longer on the dev server.
 */
export function laneBudget(prodMs: number, useProdWebServer: boolean): number {
  return useProdWebServer ? prodMs : prodMs * DEV_LANE_BUDGET_FACTOR;
}
