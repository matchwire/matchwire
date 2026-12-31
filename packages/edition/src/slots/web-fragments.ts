/**
 * The places in the web app's own pages where an EE module may put a piece of
 * UI, and the entry type of what a module puts there.
 *
 * Not a slot: nothing is registered at boot and the registry never holds
 * these. A fragment is rendered on the server and hydrated in the browser, so
 * its component has to be in the client JavaScript — and that is fixed when
 * the app is built. So a fragment belongs to the build, like a web route, and
 * to the module that carries the web routes. This package holds the points
 * and the entry's type and nothing else.
 *
 * The core declares each place by name, here, in the same change as the page
 * that renders it; a module fills a declared place and cannot add one. A
 * point's types are the whole promise the core makes to a fragment: the props
 * the page hands over, and for a point that loads, what the page's loader
 * hands over and what comes back.
 *
 * A point is of one of two kinds. At a `"fragment"` point a module's
 * component is rendered. At a `"text"` point nothing is rendered: the
 * server asks the module's function for a sentence — the words for a reason
 * only the module knows — and gets `null` for one it does not.
 */

declare const fragmentProps: unique symbol;
declare const fragmentLoad: unique symbol;
declare const fragmentText: unique symbol;

/**
 * The props a point may declare: any, except under the two names the page's
 * side of a point uses itself — `point`, how the page names the point it
 * renders, and `data`, how a component receives what its `load` answered.
 */
export type WebFragmentPointProps<TProps> = {
  readonly [TName in keyof TProps]: TName extends "point" | "data" ? never : TProps[TName];
};

/**
 * What every point is when the app runs: its id, its kind, and whether it
 * loads. The types a point was declared with are not there.
 */
export interface WebFragmentPointDeclaration {
  /** `<screen>.<place>`, in `WEB_FRAGMENT_POINT_ID_FORM`. */
  readonly id: string;
  /** Whether a component is rendered at the point, or a sentence is asked of it. */
  readonly kind: "fragment" | "text";
  /** Whether the page's loader asks the fragment for data. Never at a text point. */
  readonly load: boolean;
}

/** A point whose fragment renders from the page's props alone. */
export interface WebFragmentPoint<TProps extends object = Record<never, never>>
  extends WebFragmentPointDeclaration {
  readonly kind: "fragment";
  readonly load: false;
  /** Phantom type carrier — never present at runtime. */
  readonly [fragmentProps]?: TProps;
}

/**
 * A point whose fragment also loads: the page's loader hands it `TLoadArgs`,
 * and what it answers reaches the component as `data`.
 */
export interface WebLoadedFragmentPoint<TProps extends object, TLoadArgs, TData>
  extends WebFragmentPointDeclaration {
  readonly kind: "fragment";
  readonly load: true;
  /** Phantom type carrier — never present at runtime. */
  readonly [fragmentProps]?: TProps;
  /** Phantom type carrier — never present at runtime. */
  readonly [fragmentLoad]?: (args: TLoadArgs) => TData;
}

/**
 * A point that renders nothing: server code hands the module's function
 * `TArgs` and gets a sentence back, or `null`.
 */
export interface WebTextPoint<TArgs> extends WebFragmentPointDeclaration {
  readonly kind: "text";
  readonly load: false;
  /** Phantom type carrier — never present at runtime. */
  readonly [fragmentText]?: (args: TArgs) => void;
}

/**
 * The form of a point's id: two or more parts joined by `.`, the screen first
 * and the place on it last. A part is lower-case letters, digits and `-`,
 * starting with a letter.
 */
export const WEB_FRAGMENT_POINT_ID_FORM = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

/**
 * Declare a point. Deliberately not part of the package's public API: points
 * are declared inside this package, like slots (docs/decisions/0037).
 *
 * The function builds the value and does nothing else — it checks nothing and
 * records nothing. A page imports its point into code the browser loads, and
 * a declaration with an effect could not be dropped from the pages that do
 * not use it. The id's form and its uniqueness are held outside it: by the
 * test that walks `webFragmentPoints`, and by the web app's build when it
 * reads a module's fragments against that list.
 */
export function declareWebFragmentPoint<
  TProps extends WebFragmentPointProps<TProps> = Record<never, never>,
>(id: string): WebFragmentPoint<TProps>;
export function declareWebFragmentPoint<
  TProps extends WebFragmentPointProps<TProps>,
  TLoadArgs,
  TData,
>(id: string, options: { readonly load: true }): WebLoadedFragmentPoint<TProps, TLoadArgs, TData>;
export function declareWebFragmentPoint(
  id: string,
  options?: { readonly load: true },
): WebFragmentPointDeclaration {
  return { id, kind: "fragment", load: options?.load === true };
}

/**
 * Declare a text point. Like `declareWebFragmentPoint`, it is not part of the
 * package's public API, and it builds the value and does nothing else.
 */
export function declareWebTextPoint<TArgs>(id: string): WebTextPoint<TArgs> {
  return { id, kind: "text", load: false };
}

/**
 * What the component of a fragment at `TPoint` receives: the props the point
 * declared and, at a point that loads, what its `load` answered as `data`.
 */
export type WebFragmentProps<TPoint> =
  TPoint extends WebLoadedFragmentPoint<infer TProps, never, infer TData>
    ? TProps & { readonly data: TData }
    : TPoint extends WebFragmentPoint<infer TProps>
      ? TProps
      : never;

/**
 * The `load` of a fragment at `TPoint`: it receives what the point declared
 * and nothing else, and answers the data its component renders — or `null`
 * (or nothing) when there is nothing to render, which the page reads the same
 * way as a build without the fragment. A point that does not load has none.
 */
export type WebFragmentLoad<TPoint> =
  TPoint extends WebLoadedFragmentPoint<object, infer TLoadArgs, infer TData>
    ? (args: TLoadArgs) => TData | null | undefined | Promise<TData | null | undefined>
    : never;

/**
 * The function of a fragment at the text point `TPoint`: it receives what the
 * point declared and answers the sentence, or `null` for a case it has no
 * words for. It answers at once — a promise is not a sentence.
 */
export type WebFragmentText<TPoint> =
  TPoint extends WebTextPoint<infer TArgs> ? (args: TArgs) => string | null : never;

/**
 * One fragment an EE module puts at a point. The files are named by absolute
 * path, the way a route's module is: the component and the `load` live in
 * separate files, because the component is bundled for the browser and the
 * `load` must not be. An entry for a text point names its one function's
 * file instead.
 */
export interface WebFragmentContribution {
  /** The id of a declared point. A point takes one fragment. */
  readonly point: string;
  /**
   * The absolute path of the component's file; its default export is the
   * component. Present at a point that renders, and only there.
   */
  readonly component?: string;
  /**
   * The absolute path of the `load` file; its default export is the function.
   * Present exactly when the point loads. It reaches the server's code only.
   */
  readonly load?: string;
  /**
   * The absolute path of the file whose default export answers a text point's
   * sentence. Present at a text point, and alone there. It reaches the
   * server's code only.
   */
  readonly text?: string;
}

/**
 * The end of the style guide's sections: what a module puts here follows the
 * last core section, for the sections a module's own UI needs shown.
 */
export const styleguideSectionsPoint = declareWebFragmentPoint("styleguide.sections");

/**
 * What the web app hands the function at `proposalRefusalTextPoint`: the
 * reason word of a refusal the one question RELAYED — the module's own word,
 * carried through verbatim — and the request's translator, which reads the
 * keys of the module's own namespaces (the ones its `catalogs` merged). The
 * translator is named by shape, not by library: this package has no
 * dependency, and i18next's `t` fits it.
 */
export interface ProposalRefusalTextArgs {
  readonly reason: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/**
 * The sentence an employer reads when a proposal is refused by the one
 * question (ADR-0133) — the 409 of the candidate page's and the chat's
 * proposal: the reader's language's sentence for a reason word only the
 * module knows. The function answers `null` for a word it has no words for,
 * and the page says its generic sentence instead. The core's own refusals
 * never reach this point.
 */
export const proposalRefusalTextPoint =
  declareWebTextPoint<ProposalRefusalTextArgs>("proposal.refusal");

/**
 * What the web app hands the function at `orgSigninRefusalTextPoint`: the
 * code of a refusal the staff non-SSO session gate answered and the core
 * RELAYED — the module's own word, carried through verbatim — and the
 * request's translator, named by shape as `ProposalRefusalTextArgs` names it.
 */
export interface OrgSigninRefusalTextArgs {
  readonly code: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/**
 * The sentence a company's staff member reads when the staff sign-in is
 * refused by the one question of `staffNonSsoSessionGateSlot`
 * (./staff-session-gate.ts) — the 403 of the password sign-in's action and of
 * every other non-SSO issuance the web app answers through its refusal
 * mapping: the reader's language's sentence for a code only the module
 * knows. The function answers `null` for a code it has no words for, and the
 * action says its generic sentence instead. The core's own refusals never
 * reach this point: the action asks it for a relayed code only.
 */
export const orgSigninRefusalTextPoint =
  declareWebTextPoint<OrgSigninRefusalTextArgs>("org-signin.refusal");

/**
 * What the web app hands a fragment at each of the five paused points below
 * and at the job room's refused point: the name of the place, which the
 * fragment puts on its paragraph's `data-testid`. The page names the place;
 * the module writes the words.
 */
export interface PausedNoteProps {
  readonly testId: string;
}

/**
 * The five places the company's staff see folded where the one question
 * answers no (docs/decisions/0133, D-136 (2)): where a not-yet-mutual person
 * would stand, the core folds the cards, the counts and the empty faces on
 * the organization relationship gate's "no" — and renders nothing in their
 * place. The words for WHY belong to the module alone, so the module's
 * fragment at each point is the one paused sentence and its link. The core
 * knows a yes or a no and holds no words; a build without the module folds
 * the same and says nothing.
 */

/** The home's matched section, under its heading, where the one question answers no. */
export const homeMatchedPausedPoint =
  declareWebFragmentPoint<PausedNoteProps>("home.matched-paused");

/** The Decisions page's matched tab, in place of its cards, where the one question answers no. */
export const decisionsMatchedPausedPoint = declareWebFragmentPoint<PausedNoteProps>(
  "decisions.matched-paused",
);

/** The candidate room's folded face, under its header, where the one question answers no. */
export const candidateDetailPausedPoint =
  declareWebFragmentPoint<PausedNoteProps>("candidate-detail.paused");

/** The list's detail panel, in place of the candidate's room, where the one question answers no. */
export const listDetailPanelPausedPoint = declareWebFragmentPoint<PausedNoteProps>(
  "list-detail-panel.paused",
);

/** The job room's match band, under its heading, where the one question answers no for the organization. */
export const jobRoomMatchesPausedPoint =
  declareWebFragmentPoint<PausedNoteProps>("job-room.matches-paused");

/**
 * The job room's match band when the organization accepts but the one
 * question (ADR-0133) refuses THIS job: the core folds the band's engine
 * rows on the job's "no" — the rows already standing stay, the exclusion
 * count is not asked — and renders nothing in the paragraph's place. The
 * reason (a cap, the usage tab) is the module's word, so the module's
 * fragment here is the one sentence and its door; a build without the
 * module folds the same and says nothing. Handed `PausedNoteProps`, like the
 * five paused points.
 */
export const jobRoomJobRefusedPoint =
  declareWebFragmentPoint<PausedNoteProps>("job-room.job-refused");

/**
 * What the authentication tab of the organization settings hands a fragment
 * at `orgAuthPoliciesPoint`: the page's one submission path (D-170) — whether
 * a submission is in flight, the function that puts a form on that path and
 * answers whether it was accepted, and the path's latest answer — the
 * fetcher's answer, or without one the plain post's answer (the leg without
 * JavaScript) — from which a fragment reads the completion of its own
 * intents and nothing else. A refusal is the page's to show, in its band
 * above the cards.
 */
export interface OrgAuthPoliciesProps {
  readonly busy: boolean;
  readonly submit: (formData: FormData) => boolean;
  readonly saved: Readonly<Record<string, unknown>> | undefined;
}

/** What the authentication tab's loader hands the fragment's `load`: the organization. */
export interface OrgAuthPoliciesLoadArgs {
  readonly organizationId: string;
}

/**
 * What the fragment's `load` answers: the saved value of each switch the
 * fragment draws, under a name the module owns. The page knows neither the
 * names nor what they switch.
 */
export type OrgAuthPoliciesData = Readonly<Record<string, boolean>>;

/**
 * The authentication tab, right after the single sign-on card: where a
 * module puts the card of its own policies. The page hands the fragment its
 * submission path, and the loader hands the `load` the organization.
 */
export const orgAuthPoliciesPoint = declareWebFragmentPoint<
  OrgAuthPoliciesProps,
  OrgAuthPoliciesLoadArgs,
  OrgAuthPoliciesData
>("org-auth.policies", { load: true });

/**
 * What the authentication tab hands a fragment at `orgAuthProvisioningPoint`:
 * the same submission path as the policies card, on the same page — a
 * second card on one path, not a second path.
 */
export type OrgAuthProvisioningProps = OrgAuthPoliciesProps;

/**
 * What the authentication tab's loader hands the fragment's `load`: the
 * organization, and the origin the page took from its own URL, so an
 * address the fragment draws stands on the same origin as the addresses
 * the identity-provider cards beside it show.
 */
export interface OrgAuthProvisioningLoadArgs {
  readonly organizationId: string;
  readonly origin: string;
}

/**
 * What the fragment's `load` answers: JSON the module owns — its `load`
 * writes it and its component reads it. The page knows neither its keys nor
 * their meaning.
 */
export type OrgAuthProvisioningData = Readonly<Record<string, unknown>>;

/**
 * The authentication tab, right after the policies card's point: where a
 * module puts the card of its own joiner-and-leaver synchronisation. The page
 * hands the fragment its submission path, and the loader hands the `load`
 * the organization and the page's origin.
 */
export const orgAuthProvisioningPoint = declareWebFragmentPoint<
  OrgAuthProvisioningProps,
  OrgAuthProvisioningLoadArgs,
  OrgAuthProvisioningData
>("org-auth.provisioning", { load: true });

/**
 * What the web app hands the function at `orgAuthRefusalTextPoint`: the code
 * a before-write hook of `orgAuthBeforeProviderDeleteSlot` (./hooks.ts)
 * refused the deletion with — the module's own word, carried through
 * verbatim — and the request's translator, as `OrgSigninRefusalTextArgs`.
 */
export interface OrgAuthRefusalTextArgs {
  readonly code: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/**
 * The sentence an administrator reads when a before-write hook refused the
 * deletion of an identity provider: the reader's language's sentence for a
 * code only the module knows. A code the function has no words for is a
 * fault of the module, and the page stops rather than say a wrong sentence.
 */
export const orgAuthRefusalTextPoint =
  declareWebTextPoint<OrgAuthRefusalTextArgs>("org-auth.refusal");

/**
 * What the members tab of the organization settings hands a fragment at
 * `orgMembersRowMenuPoint`, once for each member row that has a menu: the
 * person the row is about, by id and by the name the row shows; the page's
 * one submission path — `busy`, whether it carries a send, and `submit`,
 * which puts a form on it and answers whether it was accepted; and the
 * menu's face. A row's menu shows one face at a time: its items, or the
 * in-menu confirmation of one of them. `askConfirm` turns the menu to the
 * fragment's confirmation, and `confirming` says the menu is on it — the
 * page then draws none of its own items, and the fragment draws its note,
 * its confirm and its way back in their place, and puts the focus on its
 * way back as the confirmation opens — the page moves focus only for its
 * own. Closing the menu puts it back on its items. A refusal is the page's to show, in its band above the
 * table, and so is the completion: the page says the sentence the intent
 * answered (`OrgMembersIntentResult` in ./web.ts) in its own toast, because
 * the menu — and the fragment in it — is gone by then.
 */
export interface OrgMembersRowMenuProps {
  readonly personId: string;
  readonly name: string;
  readonly busy: boolean;
  readonly submit: (formData: FormData) => boolean;
  readonly confirming: boolean;
  readonly askConfirm: () => void;
}

/**
 * What the members tab's loader hands the fragment's `load`: the
 * organization, and the people on the page of the members table being
 * shown, by id — the rows a fragment can be drawn on, and no other member.
 */
export interface OrgMembersRowMenuLoadArgs {
  readonly organizationId: string;
  readonly personIds: readonly string[];
}

/**
 * What the fragment's `load` answers: JSON the module owns — its `load`
 * writes it and its component reads it. The page knows neither its keys nor
 * their meaning, and hands every row's fragment the same value.
 */
export type OrgMembersRowMenuData = Readonly<Record<string, unknown>>;

/**
 * A member row's menu on the members tab, before the page's own items:
 * where a module puts an item of its own about that person. The page hands
 * the fragment the person, its submission path and the menu's face; the
 * loader hands the `load` the organization and the people on the page, and
 * asks only while the members table is the one shown. The intents the
 * fragment posts are the ones the module registered in
 * `orgMembersIntentSlot` (./web.ts). A row without a menu — the only
 * administrator's — has no place.
 */
export const orgMembersRowMenuPoint = declareWebFragmentPoint<
  OrgMembersRowMenuProps,
  OrgMembersRowMenuLoadArgs,
  OrgMembersRowMenuData
>("org-members.row-menu", { load: true });

/**
 * What the chat room's loader hands the fragment's `load` at
 * `messageThreadSlotsAsidePoint`: the organization; the request's URL
 * itself, so the `load` reads its own marks from the query and takes the
 * room's path as the place to return to; and the room's one fact the
 * module's rule turns on — whether the candidate stands in the room and a
 * proposed interview slot is there to confirm. Whether anything is said
 * beside the slots is the module's rule, so it lives in the `load`.
 */
export interface MessageThreadSlotsAsideLoadArgs {
  readonly organizationId: string;
  readonly url: string;
  readonly hasConfirmableProposedSlot: boolean;
}

/**
 * What the fragment's `load` answers: JSON the module owns — its `load`
 * writes it and its component reads it. The page knows neither its keys nor
 * their meaning.
 */
export type MessageThreadSlotsAsideData = Readonly<Record<string, unknown>>;

/**
 * The chat room, right after the interview slot section and before the
 * messages' heading: where a module puts what it has to say in the room. A
 * point that loads, handed no props — one place, so no `testId` either. The
 * loader hands the `load` the organization, the request's URL and whether a
 * proposed slot stands to be confirmed; a fragment's exception is the room's.
 */
export const messageThreadSlotsAsidePoint = declareWebFragmentPoint<
  Record<never, never>,
  MessageThreadSlotsAsideLoadArgs,
  MessageThreadSlotsAsideData
>("message-thread.slots-aside", { load: true });

/**
 * What the employer report hands a fragment at `reportMarketAsidePoint`: the
 * page's one submission path — whether a submission is in flight, the
 * function that puts a form on it and answers whether it was accepted, and
 * the path's latest answer, the fetcher's or the plain post's (the leg
 * without JavaScript), from which a fragment reads the completion of its own
 * intents — and the viewer's time zone, in which the page writes its dates.
 * While a submission is in flight the path drops a second one; `busy` is
 * there so a control the fragment draws can hold still with the page's own,
 * which read the same value. A refusal is the page's to show, in its band
 * above the sections.
 */
export interface ReportMarketAsideProps {
  readonly busy: boolean;
  readonly submit: (formData: FormData) => boolean;
  readonly saved: Readonly<Record<string, unknown>> | undefined;
  readonly timeZone: string;
}

/** What the employer report's loader hands the fragment's `load`: the organization and the viewer. */
export interface ReportMarketAsideLoadArgs {
  readonly organizationId: string;
  readonly personId: string;
}

/**
 * What the fragment's `load` answers: JSON the module owns — its `load`
 * writes it and its component reads it. The page knows neither its keys nor
 * their meaning.
 */
export type ReportMarketAsideData = Readonly<Record<string, unknown>>;

/**
 * The employer report's market section, right after the page's own market
 * card: where a module puts what it has to say beside the market. The page
 * hands the fragment its submission path and the viewer's time zone, and
 * the loader hands the `load` the organization and the viewer; with no
 * answer, the section is the page's own card alone. The loader asks only
 * once the organization has a published posting — the day-one page has no
 * market section.
 */
export const reportMarketAsidePoint = declareWebFragmentPoint<
  ReportMarketAsideProps,
  ReportMarketAsideLoadArgs,
  ReportMarketAsideData
>("report.market-aside", { load: true });

/**
 * What the candidate report hands a fragment at `reportsMarketAsidePoint`:
 * the viewer's time zone, in which the page writes its dates. No submission
 * path: the candidate's page beside the market has nothing to write.
 */
export interface ReportsMarketAsideProps {
  readonly timeZone: string;
}

/**
 * What the candidate report's loader hands the fragment's `load`: the
 * person's own lower bound of yearly pay per currency, from the saved
 * conditions — the value the loader already builds for the page's own market
 * tiles — and nothing else. A currency without a saved row has no key.
 */
export interface ReportsMarketAsideLoadArgs {
  readonly salaryMinByCurrency: Readonly<Record<string, number>>;
}

/**
 * What the fragment's `load` answers: JSON the module owns — its `load`
 * writes it and its component reads it. The page knows neither its keys nor
 * their meaning.
 */
export type ReportsMarketAsideData = Readonly<Record<string, unknown>>;

/**
 * The candidate report's market section, right after the page's own market
 * tiles: where a module puts what it has to say beside the market. The page
 * hands the fragment the viewer's time zone, and the loader hands the `load`
 * the person's lower bounds per currency; with no answer, the section is the
 * page's own tiles alone, and without those too the section is not
 * rendered. The loader asks on every report, paused ones included.
 */
export const reportsMarketAsidePoint = declareWebFragmentPoint<
  ReportsMarketAsideProps,
  ReportsMarketAsideLoadArgs,
  ReportsMarketAsideData
>("reports.market-aside", { load: true });

/**
 * What the candidate settings modal's AI-agent tab's wire hands the `load` of
 * a fragment at `settingsAiKeysPoint`: the signed-in person, whose keys the
 * module lists. The person's id and nothing else; what a key row is — its
 * name, its dates, its state — is the module's to know and to answer.
 */
export interface SettingsAiKeysLoadArgs {
  readonly personId: string;
}

/**
 * The candidate settings modal's AI-agent tab, at the place of the table of
 * the person's API keys (D-190): where a module that issues keys lists the
 * person's and lets them revoke one. The tab hands the fragment
 * nothing, and the wire's loader hands the `load` the person; what the
 * `load` answers is the module's own JSON, carried to its component as
 * `data` unread. With no fragment, or a `load` with nothing to show, the
 * place is empty — a candidate holds no key the core knows of.
 */
export const settingsAiKeysPoint = declareWebFragmentPoint<
  Record<never, never>,
  SettingsAiKeysLoadArgs,
  unknown
>("settings-ai.keys", { load: true });

/**
 * What the staff sign-in screen hands a fragment at
 * `orgSigninIdentifyRecoveryPoint`: whether the screen is submitting, so a
 * control the fragment draws goes quiet with the screen's own.
 */
export interface OrgSigninIdentifyRecoveryProps {
  readonly busy: boolean;
}

/**
 * The staff sign-in screen's identify step, inside its form right after the
 * "continue" button: where a module puts a way through for the administrator
 * an identity provider locked out — a submit of this same form under the
 * module's own intent, answered by its entry in `orgSigninIntentSlot`
 * (./web.ts). Reachability, never access: whoever presses it still meets the
 * session-issuance choke. Community draws nothing there.
 */
export const orgSigninIdentifyRecoveryPoint =
  declareWebFragmentPoint<OrgSigninIdentifyRecoveryProps>("org-signin.identify-recovery");

/**
 * The staff sign-in screen's single sign-on failure band, right after its
 * one generic sentence: where a module adds what it has to say under it — a
 * hint toward its own way through, say. Handed nothing; community draws
 * nothing there.
 */
export const orgSigninSsoErrorHintPoint = declareWebFragmentPoint("org-signin.sso-error-hint");

/**
 * What the staff sign-in screen hands a fragment at
 * `orgSigninPasskeyRefusalPoint`: the code the passkey ceremony's failure
 * carried, as the browser received it. The screen reads nothing into it.
 */
export interface OrgSigninPasskeyRefusalProps {
  readonly code: string;
}

/**
 * The staff sign-in screen's passkey failure band, right after its one
 * generic sentence: where a module adds the sentence for a failure code only
 * it knows — the staff session gate's own word, carried through the
 * ceremony's refusal — and draws nothing for any other code. The screen says
 * its generic sentence either way; a build without a fragment adds nothing.
 */
export const orgSigninPasskeyRefusalPoint = declareWebFragmentPoint<OrgSigninPasskeyRefusalProps>(
  "org-signin.passkey-refusal",
);

/**
 * What the web app hands the function at `orgSigninSsoStartRefusalTextPoint`:
 * the code the staff session gate (./staff-session-gate.ts) refused the
 * organization's non-SSO issuance with — the module's own word, carried
 * through verbatim — and the request's translator, as
 * `OrgSigninRefusalTextArgs`.
 */
export interface OrgSigninSsoStartRefusalTextArgs {
  readonly code: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/**
 * The sentence the identify step says when the address routed to an identity
 * provider that could not be started, and the staff session gate answered
 * that a password prompt is not one this organization's member may use: the
 * module's words for its own code, in the reader's language. Not
 * `orgSigninRefusalTextPoint`'s sentence — that one sends the reader to the
 * identity provider, which here cannot be reached. A `null` leaves the
 * screen's generic single sign-on failure sentence standing.
 */
export const orgSigninSsoStartRefusalTextPoint =
  declareWebTextPoint<OrgSigninSsoStartRefusalTextArgs>("org-signin.sso-start-refusal");

/**
 * What the staff home's loader hands the `load` of a fragment at
 * `homeStatusStripPoint`: the organization and the viewer.
 */
export interface HomeStatusStripLoadArgs {
  readonly organizationId: string;
  readonly personId: string;
}

/**
 * What the fragment's `load` answers: JSON the module owns — its `load`
 * writes it and its component reads it. The page knows neither its keys nor
 * their meaning.
 */
export type HomeStatusStripData = Readonly<Record<string, unknown>>;

/**
 * The staff home's status strip, after the strip's own cells, on a row of
 * its own across the strip: where a module puts one line about the
 * organization's present state. A point that loads, handed no props. The
 * loader asks only for a member who is not an evaluator, whose strip carries
 * the published jobs; with no answer, the strip is the page's own cells alone.
 */
export const homeStatusStripPoint = declareWebFragmentPoint<
  Record<never, never>,
  HomeStatusStripLoadArgs,
  HomeStatusStripData
>("home.status-strip", { load: true });

type CandidateStep = { readonly realm: "candidate"; readonly flow: "candidate" };
type AdminStep = { readonly realm: "staff"; readonly flow: "admin" };

/** Only an observed arrival can complete an exit. The version is for local verification only. */
export type OnboardingStepEvent =
  | ({ readonly event: "onboarding_step_view" } & (
      | (CandidateStep & { readonly step: "profile" | "conditions" | "ready" })
      | (AdminStep & { readonly step: "company" | "connect" })
      | { readonly realm: "staff"; readonly flow: "member"; readonly step: "connect" }
    ))
  | ({ readonly event: "onboarding_step_exit"; readonly version: number | null } & (
      | (CandidateStep & { readonly action: "next" | "skip" } & (
            | { readonly step: "profile"; readonly arrival: "conditions" }
            | { readonly step: "conditions"; readonly arrival: "ready" }
          ))
      | (AdminStep & {
          readonly step: "company";
          readonly arrival: "connect";
          readonly action: "next";
        })
    ));

export const onboardingStepsPoint = declareWebFragmentPoint<{
  readonly subscribe: (receive: (event: OnboardingStepEvent) => void) => () => void;
}>("onboarding.steps");

/** A committed view, or the activation of one of that page's entrances. */
export type PublicEntryEvent =
  | ({
      readonly event: "page_view";
      readonly surface: "app";
      readonly language: "en" | "ja" | "zh-Hans" | "zh-Hant";
    } & (
      | { readonly page: "landing"; readonly audience: "common" }
      | { readonly page: "public-jobs"; readonly audience: "job" }
      | {
          readonly page: "public-job";
          readonly audience: "job";
          readonly status: "public" | "paused" | "closed" | "absent";
        }
    ))
  | ({
      readonly event: "cta_click";
      readonly page: "landing";
      readonly placement: "landing";
    } & (
      | { readonly audience: "candidate"; readonly purpose: "login" | "candidateSignup" }
      | { readonly audience: "employer"; readonly purpose: "login" }
      | { readonly audience: "common"; readonly purpose: "about" }
    ))
  | ({
      readonly event: "cta_click";
      readonly audience: "job";
    } & (
      | {
          readonly page: "public-jobs" | "public-job";
          readonly purpose: "home" | "login";
          readonly placement: "header";
        }
      | { readonly page: "public-jobs"; readonly purpose: "open"; readonly placement: "list" }
      | {
          readonly page: "public-job";
          readonly purpose: "consider";
          readonly placement: "rail" | "mobile";
        }
      | { readonly page: "public-job"; readonly purpose: "login"; readonly placement: "rail" }
      | { readonly page: "public-job"; readonly purpose: "browse"; readonly placement: "status" }
    ));

/** Subscribe in a mount effect and return the cleanup. A notification grants no permission. */
export const publicEntryPoint = declareWebFragmentPoint<{
  readonly subscribe: (receive: (event: PublicEntryEvent) => void) => () => void;
}>("public.entry");

/** Same-origin correlation only. A job id must never leave the service. */
export type PublicJobReturnEvent =
  | { readonly event: "selected" | "signin"; readonly jobId: string }
  | {
      readonly event: "detail";
      readonly jobId: string;
      readonly face: "posting" | "paused" | "closed";
    };

export const publicJobReturnPoint = declareWebFragmentPoint<{
  readonly subscribe: (receive: (event: PublicJobReturnEvent) => void) => () => void;
}>("public-job.return");

/** Start optional same-origin preparation in a mount effect. A view is not a signup. */
export const authEntryPoint = declareWebFragmentPoint("auth.entry");

/**
 * The end of every document the app serves, after the page and the root's own
 * residents: one component, mounted when the document loads and kept across
 * client moves between pages; a move onto or off the root error boundary's
 * page can mount it again. It is handed nothing and reads the route and the
 * language from the router and the i18n context it is rendered in. A document
 * that has no root loader data has no catalog and renders nothing here.
 */
export const documentEndPoint = declareWebFragmentPoint("document.end");

/**
 * The end of the row of policy links on the pages that open without a
 * session, after the operator's documents and as a child of the same row:
 * where a module puts one link of its own. The row is drawn for that link
 * even when the operator configured no document. The component is handed
 * nothing and always draws its link: one that draws nothing leaves an empty
 * row where no document is configured. A page that leaves the row out leaves
 * the link out, and so does a document that has no root loader data.
 */
export const policyLinksEndPoint = declareWebFragmentPoint("policy-links.end");

/**
 * The account menu of both realms, after Help and Support and before the
 * line above Sign out: where a module puts one link of its own. The
 * component is handed nothing and draws one `DropdownMenuItem`, which gives
 * the link the menu's keys; the arrow keys reach no other element.
 */
export const accountMenuLinksPoint = declareWebFragmentPoint("account-menu.links");

/**
 * Every point the web app declares. A point is added here in the change that
 * declares it: a fragment goes to a point in this list, and to no other — the
 * web app's build refuses a module's fragment for any other place.
 */
export const webFragmentPoints: readonly WebFragmentPointDeclaration[] = [
  styleguideSectionsPoint,
  proposalRefusalTextPoint,
  orgSigninRefusalTextPoint,
  homeMatchedPausedPoint,
  decisionsMatchedPausedPoint,
  candidateDetailPausedPoint,
  listDetailPanelPausedPoint,
  jobRoomMatchesPausedPoint,
  jobRoomJobRefusedPoint,
  orgAuthPoliciesPoint,
  orgAuthRefusalTextPoint,
  orgAuthProvisioningPoint,
  orgMembersRowMenuPoint,
  messageThreadSlotsAsidePoint,
  reportMarketAsidePoint,
  reportsMarketAsidePoint,
  settingsAiKeysPoint,
  orgSigninIdentifyRecoveryPoint,
  orgSigninSsoErrorHintPoint,
  orgSigninPasskeyRefusalPoint,
  orgSigninSsoStartRefusalTextPoint,
  homeStatusStripPoint,
  publicEntryPoint,
  publicJobReturnPoint,
  authEntryPoint,
  onboardingStepsPoint,
  documentEndPoint,
  policyLinksEndPoint,
  accountMenuLinksPoint,
];
