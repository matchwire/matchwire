import type { AnyDb } from "@matchwire/db";
import type {
  JobPublicationDeliveryDestination,
  JobPublicationDeliveryNotification,
  JobPublicationDeliveryOutcome,
  PublicJobFace,
} from "@matchwire/schema";
import type { PublicationFetch } from "./publication-delivery-page";

/**
 * What a destination of the publication delivery is, to the fire that drives
 * it (ADR-0251). A destination reads its own configuration, may decline a
 * job it has nothing to hear about, and sends notices the fire has already
 * confirmed against the served page. It never reads the outbox, never writes
 * a receipt and never sees another destination: the fire owns all three.
 */

/** One confirmed notice: this deployment's public job URL, and what it now is. */
export interface PublicationNotice {
  url: string;
  notification: JobPublicationDeliveryNotification;
}

/** The outcomes a destination itself can answer with — the fire's own refusals are not among them. */
export type PublicationDestinationOutcome = Exclude<
  JobPublicationDeliveryOutcome,
  "page_unconfirmed" | "url_refused"
>;

/** One send's answer; it stands for every notice of that send. */
export interface PublicationDestinationAnswer {
  outcome: PublicationDestinationOutcome;
  /** The destination's `Retry-After`, in milliseconds, when it sent one. */
  retryAfterMs?: number | null;
}

/** A destination whose configuration is complete, for the length of one fire. */
export interface ReadyPublicationDestination {
  /** How many notices one {@link send} takes. */
  batchSize: number;
  /**
   * Asked before the served page is fetched: `send`, `unneeded` (this version
   * holds nothing to tell this destination — settled, never asked again) or
   * `later` (not now — nothing is written and the job stays owed). Absent
   * means every job is sent.
   */
  admit?(candidate: {
    notification: JobPublicationDeliveryNotification;
    face: PublicJobFace;
  }): "send" | "unneeded" | "later";
  /** Deliver 1..batchSize confirmed notices in one request. Never throws for a refusal. */
  send(notices: readonly PublicationNotice[]): Promise<PublicationDestinationAnswer>;
}

/**
 * What a destination's configuration amounts to: `dark` (not configured —
 * silence, `missing` names the variable), `misconfigured` (configured, and
 * wrong — reported) or `ready`.
 */
export type PublicationDestinationSetup =
  | { state: "dark"; missing: string }
  | { state: "misconfigured" }
  | { state: "ready"; destination: ReadyPublicationDestination };

/** What a destination's setup may read. */
export interface PublicationDestinationContext {
  env: Record<string, string | undefined>;
  /** This deployment's public web origin, already judged public and https. */
  origin: string;
  fetch: PublicationFetch;
  db: AnyDb;
  now: Date;
}

export interface PublicationDestination {
  name: JobPublicationDeliveryDestination;
  /** Read the configuration; called once per fire, only after the deployment's own gate opened. */
  setup(
    context: PublicationDestinationContext,
  ): PublicationDestinationSetup | Promise<PublicationDestinationSetup>;
}
