import { z } from "zod";
import {
  putApiScopeAdditions,
  readApiScopeAdditions,
  type StoredApiScopeAddition,
  type StoredApiScopeConsentCopy,
} from "./api-scope-store";
import { SUPPORTED_LOCALES, type SupportedLocale } from "./locale";

/**
 * API-credential scope vocabulary (ADR-0105): the permission axis of
 * `api_credentials.scopes`. The core vocabulary is CLOSED and additive-only,
 * and a loaded module may add scopes of its own beside it, once, at boot
 * ({@link installApiScopes}). A scope is
 * `<category>:<verb>` where the category mirrors the MCP tool-file domain
 * boundaries and the verb is derived from the tool's `kind` (`read` /
 * `write`) — tools never declare the verb twice. `*` is the full-privilege
 * wildcard (self-host admin god-key, DB-direct-access equivalent): valid ONLY
 * as the sole element of a scope list, so partial wildcards can never hide in
 * a grant. The vocabulary is deliberately promotable to OAuth 2.1 scopes
 * verbatim if OAuth 2.1 support is added (ADR-0073).
 *
 * ADDITIVE-ONLY: never remove or rename a member — external credentials
 * carry these strings. Finer verbs (e.g. `pipeline:convert`) may be ADDED
 * later without breaking existing grants. The one licensed exception was the
 * pre-launch scout-vocabulary retirement (ADR-0172 §3): the retired
 * messaging category's members were replaced in place, once, before any
 * external credential existed to break.
 *
 * The lists written out in this file are the CORE vocabulary, and their names
 * say so. What a process grants, validates and advertises is the core and the
 * added scopes together, read through {@link apiScopes},
 * {@link candidateOAuthScopes}, {@link employerOAuthScopes} and the two
 * validators; a constant named "core" is for what is derived from the core
 * alone. An added scope is always in a category of the module's own: which
 * consent can grant a core scope, and which verbs a core category has, is
 * decided here and nowhere else.
 */
export const CORE_API_SCOPE_CATEGORIES = [
  "search",
  "intent",
  "application",
  // The messaging domain is the ONE realm-split category pair (ADR-0171 revision):
  // `conversation` = the candidate's own conversations,
  // `thread` = the employer's inbox and triage.
  // The two faces already speak different nouns (ADR-0172 §7), and splitting
  // the CATEGORY is what keeps a candidate consent structurally unable to
  // spell an employer-face grant. Every other category stays realm-shared
  // (ADR-0105) — this pair is not a precedent for realm-prefixed vocabulary,
  // which ADR-0171 still rejects.
  "conversation",
  "thread",
  "profile",
  "posting",
  "pipeline",
  "pool",
  "analytics",
  "notification",
  // The three employer domains are additive. `company` = the
  // organization's company profile, `brief` = the per-job private brief —
  // deliberately NOT `posting`: the brief lives in a physically separate
  // house from the public contract, and being able to cut its credential
  // separately IS part of that boundary — and `staff` = the
  // per-job people assignments.
  "company",
  "brief",
  "staff",
  // A write-only category — the read-only categories' mirror image, one
  // permission for a whole face — is not among the core's: the one that
  // exists (ADR-0105's provisioning face) is a loaded module's, added as a
  // bundle in a category of the module's own. So is the anonymized
  // shared-market read (ADR-0130): viewer-independent and open to BOTH
  // actors, which is why it never rode `analytics` (every `analytics` read is
  // a viewer-scoped aggregate), and a loaded module's scope because its one
  // tool is the module's.
  // The material-request transaction layer (ADR-0163): a
  // two-actor category — the employer's ask and the candidate's answer
  // verbs share it, plus their reads — deliberately NOT `profile`: a
  // material changes hands inside a selection relationship, and cutting
  // its credential separately IS part of the disclosure boundary.
  "material",
  // Keep evaluation access separate from the talent pool. An evaluator's key must not
  // grant pool access.
  "evaluation",
  // Agents may narrow matching by adding a refusal. Only the person can remove one
  // because removal widens exposure. A separate scope keeps existing `profile:read`
  // grants from gaining access to disclosure decisions (ADR-0137).
  "disclosure",
] as const;

/**
 * The scopes a loaded module adds, as a type: empty in the core, so
 * {@link ApiScope} is exactly the core scopes there. A module that adds a
 * scope at boot declares it here by declaration merging
 * (`declare module "@matchwire/schema" { interface ApiScopeExtensions { "its_category:read": true } }`),
 * and only that module's own program sees the wider type.
 */
// biome-ignore lint/suspicious/noEmptyInterface: the merge target has to be an interface, and it is empty until a module merges into it.
export interface ApiScopeExtensions {}

type AddedApiScope = Extract<keyof ApiScopeExtensions, string>;

type CategoryOf<Scope> = Scope extends `${infer Category}:${string}` ? Category : never;

/** A core category, or the category of a scope a loaded module added. */
export type ApiScopeCategory =
  | (typeof CORE_API_SCOPE_CATEGORIES)[number]
  | CategoryOf<AddedApiScope>;

/**
 * Every core scope. `analytics` and `staff` are read-only by construction (no
 * write surface exists — the staff write verb arrives additively when the MCP
 * write face is defined); a write-only category is a loaded module's to add,
 * not the core's; `disclosure:write` carries exactly
 * the narrowing designation add and the person-level disclosure
 * setting — the designation's removal and the name's per-company
 * grant/withdrawal have no screen hand and no tool, unspellable here; every
 * other category has both verbs.
 */
export const CORE_API_SCOPES = [
  "search:read",
  "search:write",
  "intent:read",
  "intent:write",
  "application:read",
  "application:write",
  "conversation:read",
  "conversation:write",
  "thread:read",
  "thread:write",
  "profile:read",
  "profile:write",
  "posting:read",
  "posting:write",
  "pipeline:read",
  "pipeline:write",
  "pool:read",
  "pool:write",
  "analytics:read",
  "notification:read",
  "notification:write",
  "company:read",
  "company:write",
  "brief:read",
  "brief:write",
  "staff:read",
  "material:read",
  "material:write",
  "evaluation:read",
  "evaluation:write",
  "disclosure:read",
  "disclosure:write",
] as const;

export type CoreApiScope = (typeof CORE_API_SCOPES)[number];

/** A grantable scope: a core one, or one a loaded module added. */
export type ApiScope = CoreApiScope | AddedApiScope;

/** Every grantable scope of this process: the core ones, then the added ones in the order they were added. */
export function apiScopes(): readonly ApiScope[] {
  return [...CORE_API_SCOPES, ...readApiScopeAdditions().map(({ scope }) => scope as ApiScope)];
}

/**
 * One grantable scope of this process. The validator resolves the list on its
 * first use and keeps it, which is one reason the additions are fixed from the
 * first read on.
 */
export const apiScopeSchema: z.ZodType<ApiScope, ApiScope> = z.lazy(() =>
  z.enum(apiScopes() as [ApiScope, ...ApiScope[]]),
);

/** The full-privilege wildcard — valid ONLY as a scope list's sole element. */
export const API_SCOPE_WILDCARD = "*" as const;

/**
 * The candidate-consentable scope allowlist: the ONLY scopes a
 * candidate can grant to a third-party MCP client through the OAuth 2.1
 * connect-time consent flow. Employer categories (`posting`, `pipeline`,
 * `pool`, `company`, `brief`, `staff`) and the wildcard are
 * deliberately absent — a candidate consent can never mint employer
 * privilege. `analytics:read` is present like `material:write`: the category
 * is not employer-free, and what keeps the employer analytics reads off a
 * candidate token is the realm each tool declares and the registration gate
 * (ADR-0171), never this list. Shared verbatim by the authorization server
 * (scope vocabulary, consent screen) and the resource server (RFC 9728
 * `scopes_supported`), so the two faces cannot drift.
 */
export const CORE_CANDIDATE_OAUTH_SCOPES = [
  "search:read",
  "profile:read",
  "profile:write",
  "intent:read",
  "intent:write",
  "application:read",
  "application:write",
  // The candidate face of the realm-split messaging pair: the
  // person's own conversations. The employer face's `thread:*` is
  // structurally absent from this list AND from the candidate derivation —
  // a candidate consent cannot spell an employer-inbox grant at all.
  "conversation:read",
  "conversation:write",
  "notification:read",
  "notification:write",
  // The person's agent can read their own activity report. The employer tools share this
  // scope, so realm registration must keep them off the candidate server (ADR-0171).
  "analytics:read",
  // The candidate side of the material-request layer (ADR-0163):
  // listing the person's own requests and answering them (share where the
  // record already opens the material / decline). Unlike the employer categories above,
  // this one is NOT employer-free: the employer's ask shares `material:write`.
  // What keeps that ask off a candidate token is the realm the tool declares
  // and the registration gate reads (ADR-0171), never this list.
  "material:read",
  "material:write",
  // The person's own self-disclosure state: the consent ledger,
  // the companies the candidate excludes from matching, and the person-level disclosure
  // setting. The write half opens the designation ADD (`add_refusal`) — a monotone narrowing
  // of match exposure the person can undo on
  // their own screen at any time — and the setting (`set_disclosure_policy`),
  // which answers only requests and milestones that arrive after it: the
  // grant never opens anything toward a pair that already passed the stage.
  // REMOVING a designation stays the person's own screen move.
  "disclosure:read",
  "disclosure:write",
] as const satisfies readonly CoreApiScope[];

export type CoreCandidateOAuthScope = (typeof CORE_CANDIDATE_OAUTH_SCOPES)[number];

/** The two consents a scope can be granted through: a candidate's, or a staff member's. */
export type ApiScopeConsentSide = "candidate" | "employer";

const API_SCOPE_CONSENT_SIDES = ["candidate", "employer"] as const;

/** The added scopes that side's consent can grant, in the order they were added. */
function addedOAuthScopes(side: ApiScopeConsentSide): readonly ApiScope[] {
  return readApiScopeAdditions()
    .filter(({ consent }) => consent[side] !== undefined)
    .map(({ scope }) => scope as ApiScope);
}

/**
 * The scopes a candidate's consent can grant in this process: the core
 * allowlist, then the added scopes that carry a candidate consent line.
 */
export function candidateOAuthScopes(): readonly ApiScope[] {
  return [...CORE_CANDIDATE_OAUTH_SCOPES, ...addedOAuthScopes("candidate")];
}

/**
 * The employer-consentable scope allowlist (ADR-0175 R3): the ONLY
 * scopes a staff member can grant to a third-party MCP client through the
 * staff realm's OAuth 2.1 connect-time consent flow. Machine-derived, not
 * hand-curated: the list is pinned to
 * `productTools.filter((t) => t.realm === "employer" || t.realm === "both")`
 * mapped through `requiredScopeForTool` by a census test in `packages/mcp`
 * (the constant lives HERE because web and backend read it without depending
 * on the mcp package — the dependency arrow stays mcp → schema). A loaded
 * module's provisioning scope and the wildcard are structurally absent from
 * the derivation: provisioning and the god-key are never a consent away on
 * either realm.
 */
export const CORE_EMPLOYER_OAUTH_SCOPES = [
  "analytics:read",
  "brief:read",
  "brief:write",
  "company:read",
  "company:write",
  "evaluation:read",
  "evaluation:write",
  "intent:read",
  "intent:write",
  "material:write",
  "notification:read",
  "notification:write",
  "pipeline:read",
  "pipeline:write",
  "pool:read",
  "pool:write",
  "posting:read",
  "posting:write",
  "search:read",
  "staff:read",
  // The organization's inbox and triage. The person's own chats
  // bill `conversation:*`, which never appears here: the tools that read and
  // answer them do not serve the employer realm.
  "thread:read",
  "thread:write",
] as const satisfies readonly CoreApiScope[];

export type CoreEmployerOAuthScope = (typeof CORE_EMPLOYER_OAUTH_SCOPES)[number];

/**
 * What an EVALUATOR's consent can grant (ADR-0175 R3): the scopes of
 * the tools that seat can call, and no others — the staff consent screen
 * shows an evaluator these, and accepting grants these, whatever the client
 * asked for. Machine-derived like the allowlist above: pinned by the census
 * test in `packages/mcp` to the tools that declare `evaluatorSeat`, mapped
 * through `requiredScopeForTool`. A subset of the employer allowlist by type.
 */
export const CORE_EVALUATOR_SEAT_OAUTH_SCOPES = [
  "evaluation:read",
  "evaluation:write",
  "material:write",
] as const satisfies readonly CoreEmployerOAuthScope[];

/**
 * The scopes a staff member's consent can grant in this process: the core
 * allowlist, then the added scopes that carry an employer consent line.
 */
export function employerOAuthScopes(): readonly ApiScope[] {
  return [...CORE_EMPLOYER_OAUTH_SCOPES, ...addedOAuthScopes("employer")];
}

/**
 * A mintable scope list: either exactly `["*"]` (the explicit god-key) or a
 * non-empty, duplicate-free list of named scopes of this process — core or
 * added. A `*` mixed into a named list fails both arms — the wildcard is
 * all-or-nothing by construction.
 */
export const apiScopeListSchema = z.union([
  z.tuple([z.literal(API_SCOPE_WILDCARD)]),
  z
    .array(apiScopeSchema)
    .min(1)
    .refine((scopes) => new Set(scopes).size === scopes.length, {
      message: "duplicate scopes are not allowed",
    }),
]);

/**
 * The ONE scope predicate: does a credential's stored scope list
 * satisfy `required`? Pure and DB-free — the sole-element wildcard grants
 * everything, otherwise exact membership. The sole-element rule holds at
 * READ time too, not just at mint: a `*` hidden inside a named list (only
 * reachable by hand-editing rows past the mint choke point) is inert, so a
 * partial wildcard can never smuggle full privilege. Stored lists are
 * `string[]` (text[] column), so unknown strings are simply never satisfied.
 */
export function hasApiScope(scopes: readonly string[], required: ApiScope): boolean {
  return (scopes.length === 1 && scopes[0] === API_SCOPE_WILDCARD) || scopes.includes(required);
}

/**
 * One API scope a loaded module adds beside the core ones — plain data,
 * handed to {@link installApiScopes} once at boot.
 *
 * An entry adds a NEW scope, in a category of the module's own, and says
 * through whose consent it can be granted. It has no field that touches a
 * core scope or a core category, and none that places its line on a consent
 * screen: the screen is the web app's.
 */
export interface ApiScopeAddition {
  /**
   * `<category>:<verb>`: a category of lowercase letters, digits and `_`,
   * starting with a letter, and the verb `read` or `write`. The category is
   * the module's own — never a core category, so a module cannot give a core
   * category a verb the core lacks (a staff write) or put one on a consent
   * the core keeps it off.
   */
  readonly scope: string;
  /**
   * Whose consent can grant the scope, said by which lines exist: a side's
   * key carries that side's consent-screen line in every language the
   * product speaks, and a side with no key cannot grant the scope. `{}` is a
   * scope only an API key can hold. Required: an entry that says nothing
   * about consent is refused, never read as `{}`.
   */
  readonly consent: Readonly<
    Partial<Record<ApiScopeConsentSide, Readonly<Record<SupportedLocale, string>>>>
  >;
}

const ADDED_SCOPE_FORM = /^[a-z][a-z0-9_]*:(?:read|write)$/;
const ADDITION_FIELDS = ["scope", "consent"];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFilled(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Check one entry and return it in the stored shape, or throw naming the entry. */
function checkedApiScopeAddition(
  entry: unknown,
  index: number,
  taken: ReadonlySet<string>,
): StoredApiScopeAddition {
  const named = isRecord(entry) && typeof entry.scope === "string" ? ` ("${entry.scope}")` : "";
  const refuse = (reason: string): never => {
    throw new Error(`API scope addition #${index}${named}: ${reason}`);
  };
  if (!isRecord(entry)) return refuse("an entry is an object.");
  const { scope, consent } = entry;
  const unknownField = Object.keys(entry).find((field) => !ADDITION_FIELDS.includes(field));
  if (unknownField !== undefined) {
    return refuse(
      `"${unknownField}" is not a field of an entry. An entry adds one new scope and says whose consent can grant it; it cannot say anything about a core scope or about where a consent screen shows its line.`,
    );
  }
  if (typeof scope !== "string" || !ADDED_SCOPE_FORM.test(scope)) {
    return refuse(
      "scope is <category>:<verb> — a category of lowercase letters, digits and _, starting with a letter, and the verb read or write.",
    );
  }
  if ((CORE_API_SCOPES as readonly string[]).includes(scope)) {
    return refuse("scope is a core scope.");
  }
  const [category] = scope.split(":");
  if ((CORE_API_SCOPE_CATEGORIES as readonly string[]).includes(category ?? "")) {
    return refuse(
      `the category "${category}" is a core category. A core category's verbs are the core's to add: a module adds scopes in categories of its own.`,
    );
  }
  if (taken.has(scope)) return refuse("scope appears twice in the bundle.");
  if (!isRecord(consent)) {
    return refuse(
      "consent is an object: a candidate line, an employer line, both, or {} for a scope only an API key can hold.",
    );
  }
  const straySide = Object.keys(consent).find(
    (side) => !(API_SCOPE_CONSENT_SIDES as readonly string[]).includes(side),
  );
  if (straySide !== undefined) {
    return refuse(`consent has "${straySide}", which is not a side: candidate or employer.`);
  }
  const kept: { candidate?: StoredApiScopeConsentCopy; employer?: StoredApiScopeConsentCopy } = {};
  for (const side of API_SCOPE_CONSENT_SIDES) {
    if (!Object.hasOwn(consent, side)) continue;
    const copy = consent[side];
    if (!isRecord(copy)) return refuse(`consent.${side} is an object keyed by locale.`);
    const strayLocale = Object.keys(copy).find(
      (locale) => !(SUPPORTED_LOCALES as readonly string[]).includes(locale),
    );
    if (strayLocale !== undefined) {
      return refuse(
        `consent.${side} has "${strayLocale}", which is not a language the product speaks.`,
      );
    }
    const lines: Record<string, string> = {};
    for (const locale of SUPPORTED_LOCALES) {
      const line = copy[locale];
      if (!isFilled(line)) return refuse(`consent.${side} has no line for "${locale}".`);
      lines[locale] = line;
    }
    kept[side] = lines;
  }
  return { scope, consent: kept };
}

/**
 * Add API scopes beside the core ones — the one way in, meant to be called
 * once per process, at its boot, before anything reads the vocabulary (the
 * entries are a loaded module's bundle; an empty array is a process with the
 * core scopes only).
 * Every entry is checked before any is kept, so a bundle with one bad entry
 * adds nothing, and the error names the entry.
 *
 * The additions are fixed from the first read of the composed vocabulary on:
 * calling this again with the same entries changes nothing, and with
 * different ones it throws. A process that never calls it — a script, a
 * test, a browser — has the core scopes, and refuses to mint an added scope
 * like any unknown one.
 *
 * Stored scope lists are never checked against the vocabulary on the way out
 * ({@link hasApiScope} is plain membership), so a scope left on a credential
 * after its module is gone opens nothing and breaks no read.
 */
export function installApiScopes(entries: readonly unknown[]): void {
  if (!Array.isArray(entries)) {
    throw new Error("API scope additions are an array of entries.");
  }
  const taken = new Set<string>();
  const additions = entries.map((entry, index) => {
    const addition = checkedApiScopeAddition(entry, index, taken);
    taken.add(addition.scope);
    return addition;
  });
  putApiScopeAdditions(additions);
}

/**
 * The added scopes' consent-screen lines for one side, in one language,
 * keyed by scope. The core scopes are not here: their lines live in the web
 * app's own catalog. Every key has a `:` in it, so none is a name every
 * object already has; a reader looking up a caller's string still asks for an
 * own key.
 */
export function addedApiScopeConsentLabels(
  side: ApiScopeConsentSide,
  locale: SupportedLocale,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    readApiScopeAdditions().flatMap(({ scope, consent }) => {
      const line = consent[side]?.[locale];
      return line === undefined ? [] : [[scope, line]];
    }),
  );
}
