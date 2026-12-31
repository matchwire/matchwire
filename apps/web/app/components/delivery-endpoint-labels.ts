import type { TFunction } from "i18next";

/**
 * The words of a delivery endpoint on the person's own Settings — the label
 * module is their single source (§11). Copy lives in the `connections`
 * catalog; lookups are t-taking builders.
 *
 * A state is told by its word alone (§5): no colour and no dot carries it.
 */

/**
 * Whether an endpoint receives now: `paused` is the person's AI having
 * switched it off, `stopped` the breaker after repeated failures.
 */
export type DeliveryEndpointState = "receiving" | "paused" | "stopped";

/**
 * Which app registered an endpoint. `app` names it; a registration without a
 * name, or one that is gone, has `name: null`. `unrecorded` is an endpoint
 * registered before the product kept the fact, or without a connection.
 */
export type DeliveryEndpointRegistrant =
  | { kind: "app"; clientId: string; name: string | null }
  | { kind: "unrecorded" };

export function deliveryEndpointStateLabel(
  t: TFunction<"connections">,
  state: DeliveryEndpointState,
): string {
  const labels: Record<DeliveryEndpointState, string> = {
    receiving: t("endpoints.state.receiving"),
    paused: t("endpoints.state.paused"),
    stopped: t("endpoints.state.stopped"),
  };
  return labels[state];
}

/** The one line about who registered the endpoint and when; `date` arrives formatted. */
export function deliveryEndpointRegistrantLine(
  t: TFunction<"connections">,
  registrant: DeliveryEndpointRegistrant,
  date: string,
): string {
  if (registrant.kind === "unrecorded") return t("endpoints.registeredUnrecorded", { date });
  return t("endpoints.registeredBy", { app: registrant.name ?? t("oauthClientFallback"), date });
}
