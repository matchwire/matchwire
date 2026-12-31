import {
  displayOccupationRefs,
  getDb,
  type WithDesiredOccupationNames,
  type WithOccupationNames,
  withDesiredOccupationNames as withDesiredOccupationNamesIn,
  withOccupationNames as withOccupationNamesIn,
} from "@matchwire/db";
import type {
  JobFacts,
  JobPosting,
  OccupationRef,
  OccupationRefNamed,
  SupportedLocale,
} from "@matchwire/schema";

/**
 * The web's one door onto occupation display names (ADR-0237: a stored
 * reference is a number, its display name is the viewer's-language column).
 * Every loader that puts an occupation name on a page fills the document
 * HERE — the explicit keys `occupations` (a posting, a job-facts fragment) and
 * `desiredOccupations` (a profile slice) — through the db choke's
 * document-shaped fills (`withOccupationNames` / `withDesiredOccupationNames`,
 * the same two the agent tools' answers go through) over its one display rule
 * (`displayOccupationRefs`: the locale's column → the stored name → the
 * number). Nothing here walks a document for likely keys; a new face names
 * its key by calling one of these. The faces then read `entry.name` and
 * nothing else: the filled shape carries the name as a plain string.
 */

export type { WithDesiredOccupationNames };

export type DisplayedJobPosting = WithOccupationNames<JobPosting>;

export type DisplayedJobFacts = WithOccupationNames<JobFacts>;

/** The display names of a list of references, in the viewer's language, in the input's order. */
export async function displayOccupations(
  locale: SupportedLocale,
  refs: readonly OccupationRef[],
): Promise<OccupationRefNamed[]> {
  return await displayOccupationRefs(getDb(), { refs, locale });
}

/** Fill a posting's or a job-facts fragment's `occupations`; `null` passes through (the job row is gone). */
export async function withOccupationNames<T extends { occupations?: readonly OccupationRef[] }>(
  locale: SupportedLocale,
  doc: T,
): Promise<WithOccupationNames<T>>;
export async function withOccupationNames<T extends { occupations?: readonly OccupationRef[] }>(
  locale: SupportedLocale,
  doc: T | null,
): Promise<WithOccupationNames<T> | null>;
export async function withOccupationNames<T extends { occupations?: readonly OccupationRef[] }>(
  locale: SupportedLocale,
  doc: T | null,
): Promise<WithOccupationNames<T> | null> {
  return await withOccupationNamesIn(getDb(), { locale, doc });
}

export async function withDesiredOccupationNames<
  T extends { desiredOccupations?: readonly OccupationRef[] },
>(locale: SupportedLocale, doc: T): Promise<WithDesiredOccupationNames<T>> {
  return await withDesiredOccupationNamesIn(getDb(), { locale, doc });
}
