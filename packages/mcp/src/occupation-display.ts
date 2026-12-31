import {
  getOccupationNames,
  getPersonLocale,
  nameOccupationRefs,
  type WithDesiredOccupationNames,
  type WithOccupationNames,
} from "@matchwire/db";
import {
  DEFAULT_LOCALE,
  type MatchProposal,
  type OccupationRef,
  type OccupationRefNamed,
  type SupportedLocale,
} from "@matchwire/schema";
import type { ToolContext } from "./tool";

/**
 * What the reading rule needs from a caller: the database, the resolved
 * credential and the connection's language. A tool's `ToolContext` is one;
 * the EE edition's REST mirror of `match` (`POST /v1/matches`) builds one
 * from the same credential and its `Accept-Language`, so both surfaces
 * name occupations by the same rule.
 */
export type ReaderContext = Pick<ToolContext, "db" | "credential" | "locale">;

/**
 * The agent's reading of occupation names (ADR-0237: a stored reference is a
 * number; its display name is the reader's-language column). The web fills a
 * page in the viewer's UI language; an agent tool has no page, so its reader
 * is the PERSON the call is for, and the language is that person's saved
 * locale (`persons.locale`, the settings page's choice) — never the word the
 * writer typed, never the connection's language while a person is known.
 *
 * - {@link readerLocale} names the reader: the person the call acts FOR —
 *   the credential's bound person (a candidate's own key, a staff member's
 *   key), else the person the input names as the one acted for on the
 *   caller's own side (a candidate credential's `personId`, an employer
 *   credential's `actorPersonId`). A candidate an employer key reads about
 *   is never the reader: their saved language would otherwise reach the
 *   company through the names of an anonymous answer. With nobody acted for
 *   — an employer service key — the connection's language (`ctx.locale`,
 *   the `search_occupations` default), then {@link DEFAULT_LOCALE}. One
 *   database read per call, at most.
 * - {@link occupationNamer} reads every number a page carries ONCE and hands
 *   back the db choke's display rule as a pure mapper, so a list of twenty
 *   proposals costs one `getOccupationNames`, not twenty.
 * - {@link OCCUPATION_ID_SENTENCE} tells the caller how to use the name.
 */

/** Public wording for consumers outside this package. */
export const OCCUPATION_NAME_SENTENCE =
  "Occupation references in the answer carry name as the display name in the saved language " +
  "of the person this call acts for (the bound person, or the person named as the one acted " +
  "for on the caller's own side; a service key acting for nobody reads the connection's " +
  "language), so read the id as the identity, never the name.";

export const OCCUPATION_ID_SENTENCE =
  "Identify occupations by id. The name uses the acting person's saved language or, " +
  "without a person, the connection's language.";

/**
 * Who a tool's input names as the one the call acts for, per side: a
 * candidate-side tool's `personId` (the person themselves) and an
 * employer-side tool's `actorPersonId` (the staff member). Which one counts
 * is decided by the credential's realm, never by which key is present.
 */
export interface ReaderSubject {
  personId?: string;
  actorPersonId?: string;
}

/**
 * The language the answer's occupation names are read in: the bound
 * person's saved locale; else, on a candidate credential, `personId`'s and,
 * on an employer credential, `actorPersonId`'s (a bound credential's person
 * wins, and the persona check upstream already made the two agree when both
 * exist); else the connection's language, then the default. The subject is
 * read as given: an employer `actorPersonId` reaches here only through a tool
 * whose subject binding (`ifBoundElseMember`) has already admitted that
 * person as a member of the caller's organization before the handler runs.
 */
export async function readerLocale(
  ctx: ReaderContext,
  subject: ReaderSubject = {},
): Promise<SupportedLocale> {
  const actedFor =
    ctx.credential.personId ??
    (ctx.credential.realm === "candidate" ? subject.personId : subject.actorPersonId);
  const saved =
    actedFor === undefined ? null : await getPersonLocale(ctx.db, { personId: actedFor });
  return saved ?? ctx.locale ?? DEFAULT_LOCALE;
}

/** The display rule as a pure mapper over one page's already-read names. */
export type OccupationNamer = (refs: readonly OccupationRef[]) => OccupationRefNamed[];

/**
 * One read for one answer: every number in `lists` (a page's postings, its
 * profiles' desires — absent lists are skipped) goes into one
 * `getOccupationNames` call, and the mapper applies the db choke's display
 * rule (`nameOccupationRefs`: the column → the stored name → the number) to
 * each list in turn. An answer with no references reads nothing.
 */
export async function occupationNamer(
  ctx: ReaderContext,
  locale: SupportedLocale,
  lists: readonly (readonly OccupationRef[] | undefined)[],
): Promise<OccupationNamer> {
  const ids = lists.flatMap((list) => list?.map((ref) => ref.id) ?? []);
  const names =
    ids.length === 0
      ? new Map<string, string>()
      : await getOccupationNames(ctx.db, { ids, locale });
  return (refs) => nameOccupationRefs(refs, names);
}

/**
 * Both sides of every match proposal carry the reader's-language occupation
 * names (the person the call acts for — {@link readerLocale}), read once per
 * answer whatever the count. The `match` and `recommend_jobs` tools and
 * their REST mirror all answer through here.
 */
export async function nameProposalOccupations(
  ctx: ReaderContext,
  locale: SupportedLocale,
  proposals: readonly MatchProposal[],
): Promise<MatchProposal[]> {
  const name = await occupationNamer(
    ctx,
    locale,
    proposals.flatMap((proposal) => [
      proposal.candidate.desiredOccupations,
      proposal.job.occupations,
    ]),
  );
  return proposals.map((proposal) => ({
    ...proposal,
    candidate: fillDesiredOccupations(proposal.candidate, name),
    job: fillOccupations(proposal.job, name),
  }));
}

/** A document's `occupations`, filled by the mapper (the synchronous twin of the db's `withOccupationNames`); an absent key stays absent. */
export function fillOccupations<T extends { occupations?: readonly OccupationRef[] }>(
  doc: T,
  name: OccupationNamer,
): WithOccupationNames<T> {
  const { occupations, ...rest } = doc;
  return {
    ...rest,
    ...(occupations !== undefined && { occupations: name(occupations) }),
  } as WithOccupationNames<T>;
}

/** A profile slice's `desiredOccupations`, filled by the mapper; an absent key stays absent. */
export function fillDesiredOccupations<T extends { desiredOccupations?: readonly OccupationRef[] }>(
  doc: T,
  name: OccupationNamer,
): WithDesiredOccupationNames<T> {
  const { desiredOccupations, ...rest } = doc;
  return {
    ...rest,
    ...(desiredOccupations !== undefined && { desiredOccupations: name(desiredOccupations) }),
  } as WithDesiredOccupationNames<T>;
}
