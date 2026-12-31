import {
  type CredentialRealm,
  type Database,
  getOrgMembership,
  InvalidCursorError,
  jobPublishedInOrganization,
  type ResolvedCredentialIdentity,
} from "@matchwire/db";
import {
  type ApiScope,
  type ApiScopeCategory,
  type CallerContext,
  hasApiScope,
  sameUuid,
  type SupportedLocale,
  type ViewerContext,
} from "@matchwire/schema";
import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z, ZodError, type ZodRawShape } from "zod";
// A deliberate CYCLE, and the only one in this package: `employer-viewer.ts`
// imports `ToolRefusedError` from here. It resolves because both directions are
// referenced only from function bodies, never at module evaluation — so keep it
// that way: a top-level expression in `employer-viewer.ts` touching
// `ToolRefusedError` (a subclass, a frozen instance) would become a TDZ crash.
// The alternative was reading `ctx.viewer.organizationId` here directly, which
// would make a SECOND, unnamed organization choke — the exact thing
// `employer-viewer.ts` exists to prevent.
import {
  announceAnonymousProfileReturn,
  anonymousProfileReturnSlot,
  hasExtension,
} from "@matchwire/edition";
import type { ReturnedProfile } from "./anonymous-profile-return";
import { employerViewer } from "./employer-viewer";
import {
  type CaptureException,
  type McpInternalFailurePlace,
  type McpInternalFailureStage,
  recordMcpInternalFailure,
} from "./internal-failure";
import {
  OTHER_PARTY_TEXT_KEY,
  type OtherPartyText,
  otherPartyOf,
  otherPartyTextFieldsOnce,
  otherPartyTextFor,
  otherPartyTextSchema,
} from "./other-party-text";
// TYPE-ONLY on purpose: tool-error pulls `@matchwire/rag`, whose OpenAI
// provider captures env at module load — a runtime import here would load it
// the moment ANY test imports `registerProductTool`, before an embeddings
// stub can set OPENAI_BASE_URL. The invalid-cursor payload below is inlined
// (mirroring `toolErrorPayloadFromDbError`'s table) for the same reason.
import type { ToolErrorPayload } from "./tool-error";
import { bindListCursor, listCursorCall, unbindListCursor } from "./pagination";
import { renderToolError, type ToolDisplayText } from "./tool-text";
import { type ScreenLabels, screenLabelsSchema } from "./screen-labels";
import { lowercaseUuidInput, uuidInputPlan } from "./uuid-input";

/**
 * The tool-registration foundation (ADR-0073): every tool on the
 * product MCP server is a {@link ToolDefinition} registered through
 * {@link registerProductTool}, which wraps the handler uniformly —
 * ids to lower case → the bound person filled in → input refine → scope, persona and seat checks → published-job check (employer
 * writes on a job) → handler → output parse → the mark on the other party's
 * text → `structuredContent` + text mirror → error mapping. These conventions are enforced structurally rather
 * than by review:
 *
 * - EVERY tool declares an MCP `outputSchema` derived from the canonical
 *   `@matchwire/schema` contracts (ADR-0065) and returns `structuredContent`
 *   that Zod-parses against it, plus a text mirror: the JSON of the same
 *   object, for a client that reads text.
 * - A text field of an output says who writes its value (`writtenBy`), and a
 *   result that can hold the other party's text starts with one field that
 *   names those fields and says they are data (`other-party-text.ts`). The
 *   wrapper adds it; no handler does.
 * - Whether a write may run is decided by the credential alone — the scopes
 *   the person granted on the OAuth consent screen and the persona the
 *   credential is bound to (`docs/product-canon.md` §5). A tool may declare
 *   {@link WriteToolDefinition.publishedJob}, the employer-realm rule that
 *   an outward write acts only on a published job.
 * - A handler failure surfaces as a stable, non-leaky `isError` result — no
 *   stack traces, no existence oracles about other organizations' data. Caller
 *   bugs (input validation) surface their Zod issues, which are safe.
 */

/**
 * The resolved credential's permission model (ADR-0105): what the
 * caller's `api_credentials` row granted. Enforced ONCE in
 * {@link registerProductTool} — tools never re-check scopes themselves.
 */
export interface ToolCredential {
  /** Granted scopes verbatim (scope strings as minted, or `["*"]` = god-key). */
  scopes: readonly string[];
  /** The bound persona (persons.id), or `null` for an unbound service key. */
  personId: string | null;
  /**
   * Which face the caller speaks for (ADR-0170). TWO ORTHOGONAL AXES: `realm`
   * is which face, `personId` is who the caller acts as. A handler choosing
   * between a candidate-side and an employer-side read asks `realm`; the
   * persona check below asks `personId`. Neither substitutes for the other.
   */
  realm: CredentialRealm;
  /**
   * The stored credential row the caller rode — `api_credentials.id`, or the
   * staff access token with its user and client — for the writes that record
   * who passed under which credential (ADR-0080, the external-publication
   * history). `null` is the candidate face; absent is a context assembled
   * without a resolver, which the reference builders refuse rather than fill.
   */
  identity?: ResolvedCredentialIdentity | null;
  /**
   * The OAuth client of the candidate-face connection the caller rode, for
   * the delivery endpoint that records who registered it (ADR-0106). Absent
   * on the staff face, on a key and on a context built without a resolver.
   */
  oauthClientId?: string;
  /** Internal row ID for rechecking the original grant during registration. */
  oauthAccessTokenId?: string;
}

/** What every handler gets: the authenticated caller + the shared seams. */
export interface ToolContext {
  /** Absent on transports without a per-request privacy signal. */
  profileGpc?: boolean;
  stageProfile?: (profile: ReturnedProfile) => void;
  activity?: ReturnType<typeof import("@matchwire/edition").beginMcpOperation>;
  db: Database;
  /**
   * The per-caller identity; tools never resolve identity themselves. A
   * {@link CallerContext}, so the organization is present only when the
   * authenticating face has one — a handler that needs one takes the
   * `employerViewer` choke (`employer-viewer.ts`) and cannot skip it, because
   * this type does not satisfy `DisclosureContext`.
   */
  viewer: CallerContext;
  /** The caller's permission model, enforced by the wrapper and exposed read-only to handlers. */
  credential: ToolCredential;
  /** Transport-local display locale; identity and credentials never carry it. */
  locale?: SupportedLocale;
  /**
   * The web app's public origin (`MW_PUBLIC_WEB_URL`, the oauth-discovery
   * contract): lets a tool hand back an ABSOLUTE link into the
   * person's own UI. Unconfigured (local stdio, tests) means links stay
   * app-relative paths — the link's essence is "the seat is here"; the
   * origin is a transport convenience.
   */
  publicWebUrl?: string;
  /**
   * The process's error tracker, handed in by whoever built the server
   * (`createMcpServer`'s `captureException`): a failure answered `internal`
   * is reported through it once, beside the stderr line written either way
   * (`internal-failure.ts`). Absent on stdio and in a context assembled by
   * hand — the stderr line is then the whole record.
   */
  captureException?: CaptureException;
}

/**
 * A stable, safe-to-surface in-band refusal: thrown by a tool's
 * `publishedJob` resolver or handler when the caller must see WHY (unknown
 * person, version conflict). The wrapper renders from the machine
 * payload or typed display override; raw Error.message remains diagnostic
 * only and is never a wire fallback. Everything not thrown as this
 * class keeps mapping to the localized `internal` fallback.
 */
export class ToolRefusedError extends Error {
  override name = "ToolRefusedError";
  /**
   * The machine-readable envelope payload, surfaced as the refusal's last
   * content block alongside the rendered text. OPTIONAL as a
   * migration safety valve: a payload-less refusal falls back to plain
   * `code: "refused"` (no reason), so no catch site is forced to change in
   * lockstep. Populate it via `toolErrorPayloadFromDbError` when re-wrapping
   * a db typed error.
   */
  readonly payload?: ToolErrorPayload;
  /** Wire-only typed display override; raw Error.message is never a translation key. */
  readonly display?: ToolDisplayText;
  constructor(message: string, payload?: ToolErrorPayload, display?: ToolDisplayText) {
    super(message);
    if (payload !== undefined) this.payload = payload;
    if (display !== undefined) this.display = display;
  }
}

/** The parsed input/output of a Zod raw shape. */
type ShapeOutput<Shape extends ZodRawShape> = z.output<z.ZodObject<Shape>>;

/**
 * The persona-subject declaration (ADR-0105): who this call acts
 * as/for — the human principal, extracted from the input. Target persons
 * (a conversation's counterpart, an evaluation's subject, pool members) are NOT
 * subjects and must not be declared — they stay the disclosure layer's
 * jurisdiction.
 *
 * - `binding: "required"` — the person named is the caller itself: an unbound
 *   credential is refused (`binding_required`) whatever scopes it holds, the
 *   sole-element wildcard included. The supervisor-blind MCP equivalent
 *   (ADR-0098) — no unbound key reaches a tool that declares it.
 * - `binding: "ifBound"` — the tools of both realms whose input names a
 *   person and that an unbound key may call too: a bound credential is held
 *   to its persona, and this declaration asks an unbound one nothing about
 *   the person it names. It never makes the
 *   key that person: the candidate's arm of an input-faced tool refuses the
 *   employer realm (`realm-arm.ts`), and its employer arm holds the named
 *   actor to the caller's roster itself (`interest-tools.ts`).
 * - `binding: "ifBoundElseMember"` — the same, PLUS a roster fence on the
 *   unbound arm: the named person must hold an `org_memberships`
 *   row in the CALLER'S OWN organization, or the call is refused
 *   (`subject_not_member`). For the employer-realm tools whose subject is an
 *   acting staff member — a service key may still act for a person, but only
 *   for one on the roster its own operator controls. Named for the mechanism
 *   like the rest of the family, because that is what it is: `ifBound`, else
 *   a member.
 *
 * Whichever the value, when the credential is bound and the input names a
 * person that differs from the bound one, the call is refused
 * (`persona_mismatch`) — a pure comparison, no DB read, no existence oracle.
 * When the credential is bound and the input leaves the person out, the bound
 * person is the one the call acts for ({@link withBoundPerson}).
 */
export interface PersonaSubject<InShape extends ZodRawShape = ZodRawShape> {
  /**
   * The input field that holds the acting person (persons.id). A name and not
   * a function, so the wrapper can write the field as well as read it.
   * {@link defineTool} holds the name to the tool's own input shape: a renamed
   * field does not compile until its declaration follows.
   */
  field: string;
  binding: "required" | "ifBound" | "ifBoundElseMember";
  /**
   * For a tool on which a call without the person is not always a call for
   * the caller (`match`, whose other arm names a job): whether this call is
   * one the bound person is filled into. Undeclared means every call.
   */
  fillWhen?(input: ShapeOutput<InShape>, credential: ToolCredential): boolean;
}

/**
 * The fields of an input shape that can hold a person id: those whose value
 * is a string, or a string that may be left out.
 */
type PersonField<InShape extends ZodRawShape> = {
  [Key in keyof InShape & string]: InShape[Key] extends z.core.$ZodType<string | undefined>
    ? Key
    : never;
}[keyof InShape & string];

/**
 * What {@link defineTool} asks of a subject beyond its own type: the field it
 * names is one of the tool's person fields. Asked there and not on
 * {@link PersonaSubject}, because a type that reads the keys of the shape
 * would stop a specific definition from reading as an erased one
 * ({@link AnyToolDefinition}).
 */
type NamesPersonField<InShape extends ZodRawShape> = {
  subject: NoPersonaSubject | { field: PersonField<InShape> };
};

/**
 * Use `NO_SUBJECT` when the input names no acting person. A recipient,
 * assignee or person being evaluated is a target and does not count as
 * the caller. See `tool-scope.test.ts` for the cases.
 *
 * The explicit `binding: "none"` distinguishes this choice from a missing
 * declaration, which the server rejects. Every tool has a binding, so
 * callers can inspect `tool.subject.binding` without a null check.
 */
export interface NoPersonaSubject {
  binding: "none";
  /** No subject means no person field: declaring one is a type error, not a no-op. */
  field?: never;
  fillWhen?: never;
}

/** A tool's mandatory subject declaration: a persona binding, or an explicit none. */
type ToolSubject<InShape extends ZodRawShape = ZodRawShape> =
  | PersonaSubject<InShape>
  | NoPersonaSubject;

/**
 * The single value every subject-less tool declares — one grep point for the
 * whole set, the way `realm: "both"` is for two-faced tools. Frozen because
 * it is shared by reference across the registry.
 */
export const NO_SUBJECT: NoPersonaSubject = Object.freeze({ binding: "none" });

/**
 * Which face(s) a tool serves (ADR-0171): one credential realm, or both of
 * them. `"both"` is a THIRD value rather than the absence of a declaration —
 * serving both faces is a claim a tool makes and a census test checks, never
 * a state it falls into.
 */
type ToolRealm = CredentialRealm | "both";

interface ToolBase<InShape extends ZodRawShape, OutShape extends ZodRawShape> {
  /** Stable snake_case public name — the API surface the capability PRDs extend. */
  name: string;
  /** Read by a person, on a connector page or a permission prompt: a short phrase in the product's words (ADR-0073). */
  title: string;
  /**
   * Read by the AI when it chooses and prepares a call (ADR-0073). Refused
   * over {@link TOOL_DESCRIPTION_MAX_BYTES}. Start with the action in at most
   * {@link FIRST_SENTENCE_MAX_BYTES} UTF-8 bytes, including the punctuation.
   */
  description: string;
  /**
   * Mandatory: the tool's one scope category, billed on every face the tool
   * serves — two faces that bill different categories are two tools
   * (ADR-0171). The required scope is machine-derived as `<scope>:<kind>`
   * ({@link requiredScopeForTool}) — tools never declare the verb twice.
   * Compile-forced: a tool without a scope does not compile.
   */
  scope: ApiScopeCategory;
  /**
   * Mandatory: which face(s) this tool serves (ADR-0171). `createMcpServer`'s
   * registration loop skips a tool whose realm does not admit the caller's
   * credential realm, so on the other face the name is indistinguishable from
   * one that never existed — the posture a loaded module's tool bundle gives a
   * name the community edition never registers (ADR-0131), one axis over.
   *
   * Mandatory, NOT optional-with-a-default: an omitted realm would mean
   * "serve both faces" — the direction of the defect this closes.
   *
   * `"both"` is admissible only for a tool that is realm-INDEPENDENT (its
   * result turns on neither the caller's organization nor the caller's
   * person) or that forks EXPLICITLY on `ctx.credential.realm` so each face
   * is narrowed to its own subject. A claim of "common to both" is not an
   * entry condition; `tool-scope.test.ts` pins the rule per tool.
   */
  realm: ToolRealm;
  /**
   * Mandatory: who this call acts as/for — a {@link PersonaSubject} binding,
   * or {@link NO_SUBJECT} when the tool has no acting-person axis at all.
   *
   * Mandatory for the same reason as `realm`, one axis over: an OMITTED
   * subject used to mean "run no persona check", so the unsafe direction was
   * the one you reached by forgetting. Every tool now answers the question,
   * and answering "no subject" is a claim the census test holds to a rule
   * ({@link NoPersonaSubject}).
   */
  subject: ToolSubject<InShape>;
  /**
   * Whether an employer credential bound to a person in the EVALUATOR seat
   * may call this tool (ADR-0091, ADR-0105): `true` on the evaluation-request
   * tools an evaluator works with, absent everywhere else. Absent is the
   * closed side, so a tool nobody thought about is not open to the seat —
   * and `false` is not writable, because a second spelling of "closed" would
   * let a census read the two apart. Read only by {@link seatRefusal};
   * `tool-scope.test.ts` pins the set of names that carry it.
   */
  evaluatorSeat?: true;
  inputSchema: InShape;
  /**
   * Mandatory: derived from `@matchwire/schema`, never hand-rolled. Its field
   * descriptions are reference text for a developer: an AI must be able to act
   * without them (ADR-0073).
   */
  outputSchema: OutShape;
  /**
   * Cross-field input validation the raw shape cannot express (e.g. XOR).
   * Throw `ZodError` for caller bugs — its issues are surfaced to the caller.
   */
  refineInput?(input: ShapeOutput<InShape>): ShapeOutput<InShape>;
  handler(input: ShapeOutput<InShape>, ctx: ToolContext): Promise<ShapeOutput<OutShape>>;
}

export interface ReadToolDefinition<
  InShape extends ZodRawShape = ZodRawShape,
  OutShape extends ZodRawShape = ZodRawShape,
> extends ToolBase<InShape, OutShape> {
  kind: "read";
  /** Display words sent alongside the payload on the first reads only. */
  screenLabels?: ScreenLabels;
  /**
   * Compile-forced honesty, following the `scope` pattern:
   * `readOnlyHint: true` by construction — a read tool cannot claim
   * otherwise — and `openWorldHint` is a mandatory declaration (`false` for
   * closed-domain tools over the organization's own corpus). `destructiveHint` /
   * `idempotentHint` are type-forbidden here: per the MCP spec they are only
   * meaningful when `readOnlyHint` is false.
   */
  annotations: {
    readOnlyHint: true;
    openWorldHint: boolean;
    destructiveHint?: never;
    idempotentHint?: never;
  };
}

/**
 * The published-job resolver's function type, written through the
 * method-syntax bivariance pattern deliberately: a property-typed function
 * is strictly contravariant in its parameter, which would break the erasure
 * of every specific `ToolDefinition<...>` to {@link AnyToolDefinition} — the
 * same relaxation TypeScript grants `handler` by its method syntax. A
 * resolver answers `null` when the write names no job at all — a slot on an
 * agreed-terms seat (ADR-0229) — and the gate then has nothing to check.
 */
type PublishedJobResolver<InShape extends ZodRawShape> = {
  resolve(input: ShapeOutput<InShape>, ctx: ToolContext): string | null | Promise<string | null>;
}["resolve"];

export interface WriteToolDefinition<
  InShape extends ZodRawShape = ZodRawShape,
  OutShape extends ZodRawShape = ZodRawShape,
> extends ToolBase<InShape, OutShape> {
  kind: "write";
  /**
   * Compile-forced honesty: every write declares all three
   * behavioral hints — omitting one is a compile error, so no future tool
   * silently ships the worst-case MCP client defaults. `destructiveHint: false`
   * ONLY for purely additive operations (never updates/deletes existing
   * data); `idempotentHint: true` ONLY IF an identical replay causes no
   * additional user-visible effect (same-success no-op, latest-wins to the
   * same end state, or a typed refusal with zero writes); `openWorldHint:
   * false` for closed-domain tools over the organization's own DB corpus. Hints
   * are advisory metadata only — the scope and persona checks remain
   * the enforcement. "Purely additive" is judged over the tool call's entire
   * synchronous effect closure — the choke function plus its callees, everything
   * in the same transaction, and any post-commit fan-out the call itself
   * executes — with no distinction between the primary object and derived
   * effects. Asynchronous jobs the call merely enqueues are separate operations
   * outside that closure (the enqueue itself is an additive write).
   */
  annotations: {
    readOnlyHint: false;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  /**
   * The employer-realm published-job rule: an outward write toward a
   * candidate (a reply, a pipeline move, a slot, a material ask) acts only
   * on a job the caller's organization has published — the hiring team's
   * permission is the posting being live, exactly as on the employer app.
   * The resolver names the job this call acts on (it may resolve identity
   * first, and a {@link ToolRefusedError} it throws surfaces verbatim); the
   * wrapper then refuses `job_not_published` when that job is not published
   * in the caller's organization, BEFORE the handler runs.
   *
   * Consulted for an EMPLOYER credential only: a candidate-realm write is
   * decided by scope and persona alone, so a `realm: "both"` tool's candidate
   * face never reaches this resolver. Undeclared = the write has no job
   * axis (every candidate write, and the organization's own material —
   * postings, briefs, pools, webhooks — and publishing a posting, the
   * credential's own act). `description-guidance.test.ts` pins which
   * employer writes declare it.
   */
  publishedJob?: PublishedJobResolver<InShape>;
}

export type ToolDefinition<
  InShape extends ZodRawShape = ZodRawShape,
  OutShape extends ZodRawShape = ZodRawShape,
> = ReadToolDefinition<InShape, OutShape> | WriteToolDefinition<InShape, OutShape>;

/** A tool definition with its shape generics erased, for heterogeneous registries. */
export type AnyToolDefinition = ToolDefinition;

/**
 * Identity with inference: define a tool once, fully typed. The one check it
 * adds to the definition's own type is that a declared subject names a person
 * field of this tool's input ({@link NamesPersonField}).
 */
export function defineTool<InShape extends ZodRawShape, OutShape extends ZodRawShape>(
  tool: ToolDefinition<InShape, OutShape> & NamesPersonField<InShape>,
): ToolDefinition<InShape, OutShape> {
  return tool;
}

/**
 * The required scope of a tool, machine-derived from the category
 * declaration × verb from `kind` — the same member on every face the tool
 * serves. The read-only-by-construction categories (`analytics`, `staff`) have
 * no write tool — their write verbs are absent from the `CORE_API_SCOPES`
 * vocabulary — so the cast is safe for every registrable tool.
 */
export function requiredScopeForTool(tool: Pick<AnyToolDefinition, "scope" | "kind">): ApiScope {
  return `${tool.scope}:${tool.kind}` as ApiScope;
}

/**
 * Whether a tool's declared realm admits a credential of `realm` (ADR-0171).
 * Read at COMPOSITION time by `createMcpServer`'s registration loop, never per
 * call: a tool this returns `false` for is not registered at all, so there is
 * no call to check.
 */
export function toolServesRealm(
  tool: Pick<AnyToolDefinition, "realm">,
  realm: CredentialRealm,
): boolean {
  return tool.realm === "both" || tool.realm === realm;
}

/**
 * Whether a definition's `subject` is one of the admitted values. The types already guarantee it; this is the runtime half of the
 * fail-closed guard, for the ways around them — a cast to
 * {@link AnyToolDefinition}, a JS caller, a dynamically built definition.
 *
 * Deliberately an allowlist and not merely "present": `{}` and
 * `{ binding: "ifbound" }` are absent declarations wearing an object, and
 * admitting them would reopen exactly the pass-through this inverts — the
 * persona block would run with nothing to compare and nothing to require.
 */
function declaresSubject(subject: ToolSubject | undefined): boolean {
  const binding = subject?.binding;
  return (
    binding === "none" ||
    binding === "required" ||
    binding === "ifBound" ||
    binding === "ifBoundElseMember"
  );
}

/**
 * `sameUuid` and not `!==`: the wrapper hands this lower-case ids, but the
 * REST mirror calls {@link personaRefusal} with an input the wrapper never
 * saw, and the same person in another spelling is not somebody else.
 */
function isPersonaMismatch(subject: string | undefined, personId: string) {
  return subject !== undefined && !sameUuid(personId, subject);
}

/** The acting person an input names, or `undefined` when it names none. */
function subjectOf(subject: PersonaSubject, input: Record<string, unknown>): string | undefined {
  const person = input[subject.field];
  return typeof person === "string" ? person : undefined;
}

/**
 * The input a call is run with: `input` itself, or `input` with the bound
 * person written into the tool's subject field when the call left it out
 * (ADR-0105). A bound credential acts for one person, so the server holds the
 * answer to the question the field asks, and a caller that cannot read a
 * `persons.id` anywhere does not have to supply one.
 *
 * Pure, and beside {@link personaRefusal} for the same reason that function
 * takes the tool: the registration wrapper calls it, and a surface that
 * mirrors a tool can call it with that tool before its own input rule.
 *
 * Unchanged when the tool declares no subject, when the credential is
 * unbound (an organization's key acts for nobody, so it names the person or
 * the tool's own input rule answers), when the call names a person (the
 * persona check judges it), and when the tool's `fillWhen` says this call is
 * not one for the caller.
 */
export function withBoundPerson<Input extends Record<string, unknown>>(
  tool: Pick<AnyToolDefinition, "subject">,
  input: Input,
  credential: ToolCredential,
): Input {
  const { subject } = tool;
  if (!declaresSubject(subject) || subject.binding === "none") return input;
  if (credential.personId === null || input[subject.field] !== undefined) return input;
  if (subject.fillWhen !== undefined && !subject.fillWhen(input, credential)) return input;
  return { ...input, [subject.field]: credential.personId };
}

/**
 * The PURE half of the persona-binding decision (ADR-0105): a tool's `subject`
 * declaration × the resolved credential → the refusal, or `undefined` to
 * proceed. Comparisons only — no DB read, so no existence oracle: an unknown
 * person and a real one that is simply not the bound persona are
 * byte-identical refusals.
 *
 * Takes the {@link ToolCredential} rather than the `ToolContext` that holds
 * it, and the TOOL rather than a loose subject declaration — the same two
 * choices `employerViewer` (`employer-viewer.ts`) made for the same reason.
 * The EE edition's REST mirror of `match` resolves the same credential and
 * needs this same rule; a `ToolContext`-shaped parameter would
 * have forced a differently-named twin there, and passing the declaration
 * loose would have let the mirror copy `subject.field` and `requiredScope` into
 * itself. Passing `matchTool` keeps the declaration in `tools.ts` the single
 * truth both surfaces read.
 *
 * "Pure half" and not "the whole decision": `binding: "ifBoundElseMember"` carries a second, IMPURE arm — a roster lookup — that lives in
 * {@link subjectMembershipRefusal} because it needs a database and this
 * signature deliberately has none. The split is not a hedge; it is what keeps
 * a synchronous caller able to enforce everything enforceable without one.
 * The obligation it creates: a surface calling this must ALSO call the other
 * before serving a tool that declares the fourth value, or it silently serves
 * the unfenced behavior. No REST-mirrored tool declares it today, and
 * a test of the EE edition fails the moment one does — the mirror learns
 * from a red test rather than from a comment.
 */
export function personaRefusal(
  tool: Pick<AnyToolDefinition, "subject" | "scope" | "kind">,
  input: Record<string, unknown>,
  credential: ToolCredential,
): ToolErrorPayload | undefined {
  // A missing or invalid declaration is a server error. Reporting a
  // permission failure would send the operator looking for a missing grant.
  // Only an explicit `binding: "none"` skips the check.
  if (!declaresSubject(tool.subject)) return { code: "internal" };
  if (tool.subject.binding === "none") return undefined;
  if (credential.personId !== null) {
    // A bound credential acts ONLY as its person — on every declaring
    // tool, required and ifBound alike.
    const subject = subjectOf(tool.subject, input);
    if (isPersonaMismatch(subject, credential.personId)) {
      return { code: "forbidden", reason: "persona_mismatch" };
    }
    return undefined;
  }
  if (tool.subject.binding === "required") {
    // The supervisor-blind MCP equivalent (ADR-0098/0105): an unbound key
    // acts as nobody, so it cannot reach a tool that acts as its caller. The
    // wildcard grants every scope and no person, so it changes nothing here.
    return {
      code: "forbidden",
      reason: "binding_required",
      details: { requiredScope: requiredScopeForTool(tool) },
    };
  }
  return undefined;
}

/**
 * The IMPURE half, and the ONE org-membership question the authorization layer
 * asks about a SUBJECT: is the person this call names as its actor on
 * the caller's own `org_memberships` roster? Returns the refusal payload, or
 * `null` when the call may proceed — a value rather than a throw because the
 * `binding: "ifBoundElseMember"` arm runs in the authorization block, which
 * sits OUTSIDE the wrapper's catch and ahead of the handler by design.
 * NOTHING escapes: `null` means "proceed", so every failure mode has to become
 * a payload here or it becomes a pass.
 *
 * Shared by the two enforcement sites so the predicate, the refusal envelope,
 * and the bound-credential carve-out below are decided once: the declaration
 * arm in {@link registerProductTool}, and `interest-tools.ts`'s
 * `job_to_person` arm, whose subject changes species per call (`realm: "both"`)
 * and so cannot be settled by a declaration at all.
 *
 * A BOUND credential returns `null` here: it is already held to its own
 * persona by {@link personaRefusal}, and the roster question about the person
 * it is bound to was asked before this one, on every tool, by
 * {@link seatRefusal}. This function's question is about the person an
 * unbound service key NAMES.
 *
 * No existence oracle. `getOrgMembership` answers the same `null` for a
 * nonexistent person, another organization's member, and a candidate who
 * belongs to no organization, so the three refusals are byte-identical; and
 * what a refusal discloses is only that the person is absent from the
 * caller's OWN roster, which the caller can already enumerate.
 */
export async function subjectMembershipRefusal(
  ctx: ToolContext,
  subjectPersonId: string,
  requiredScope: ApiScope,
): Promise<ToolErrorPayload | null> {
  if (ctx.credential.personId !== null) return null;
  // EVERYTHING here is inside the catch, including the database read: the
  // authorization block that calls this runs BEFORE the wrapper's own try, so
  // an escaping rejection would reach the SDK's generic mapper, which puts
  // `Error.message` on the wire. A pool timeout must not be the one
  // path that leaks a driver message and drops the ADR-0073 envelope.
  try {
    // The ONE named choke to an organization-narrowed read — this
    // site is deliberately findable by grepping its name. Unreachable in
    // practice: an unbound credential is an `api_credentials` row, whose
    // organization is a column.
    const organization: ViewerContext = employerViewer(ctx.viewer);
    const membership = await getOrgMembership(ctx.db, organization, { personId: subjectPersonId });
    return membership === null
      ? { code: "forbidden", reason: "subject_not_member", details: { requiredScope } }
      : null;
  } catch (error) {
    // Preserve the organization error from `employerViewer`. Other failures get a bare
    // internal error so database details cannot escape. Neither case may return null.
    const payload = unreadRosterPayload(error);
    // The wrapper records it: this function is also called from inside a
    // handler, which throws the payload on, and only the wrapper knows the
    // tool. The error is kept for it under the payload's identity.
    if (payload.code === "internal") unreadMembershipCauses.set(payload, error);
    return payload;
  }
}

/** What a roster read that could not be made answers: the thrown refusal's own payload, else `internal`. */
function unreadRosterPayload(error: unknown): ToolErrorPayload {
  return error instanceof ToolRefusedError
    ? (error.payload ?? { code: "internal" })
    : { code: "internal" };
}

/** The error behind each `internal` payload {@link subjectMembershipRefusal} answered. */
const unreadMembershipCauses = new WeakMap<ToolErrorPayload, unknown>();

/**
 * The seat check (ADR-0105, ADR-0091): an employer credential BOUND to a
 * person acts with that person's seat as it is NOW, read from
 * `org_memberships` on every call — never from the credential, which was
 * minted when the seat may have been another one. Returns the refusal, or
 * `null` when the call may proceed:
 *
 * - no row in the credential's own organization → `subject_not_member`. A
 *   person removed from the roster, and one who was only ever a member of a
 *   different organization, are the same `null` from `getOrgMembership`.
 * - the evaluator seat, on an entrance that does not open to it
 *   (`admitsEvaluator` — a tool's {@link ToolBase.evaluatorSeat}) →
 *   `seat_restricted`.
 * - admin and member → proceed. Any other role value is refused like the
 *   evaluator on a closed entrance: a seat this function has not been taught
 *   is not a full one.
 *
 * A candidate-realm credential and an unbound key read nothing and proceed:
 * the first has no seat, and the second is the organization's own key, whose
 * roster question is {@link subjectMembershipRefusal}'s.
 *
 * Takes the three fields it reads rather than a `ToolContext`, so the REST
 * entrance (`apps/backend`), which has a resolved caller and no tool, asks
 * the same function. Like the roster fence, it runs outside the wrapper's
 * catch, so nothing escapes: `null` means "proceed", and every failure —
 * `employerViewer`'s organization-less refusal, a driver error — becomes a
 * payload. A read that could not be made is recorded here, where the error
 * is in hand, under the tool or the route the caller names in `place`, and
 * reported through the caller's `captureException` when it carries one.
 */
export async function seatRefusal(
  caller: Pick<ToolContext, "db" | "viewer" | "credential" | "captureException">,
  admitsEvaluator: boolean,
  requiredScope: ApiScope,
  place?: McpInternalFailurePlace,
): Promise<ToolErrorPayload | null> {
  const { personId, realm } = caller.credential;
  if (realm !== "employer" || personId === null) return null;
  try {
    const organization: ViewerContext = employerViewer(caller.viewer);
    const membership = await getOrgMembership(caller.db, organization, { personId });
    if (membership === null) {
      return { code: "forbidden", reason: "subject_not_member", details: { requiredScope } };
    }
    if (membership.role === "admin" || membership.role === "member") return null;
    return admitsEvaluator && membership.role === "evaluator"
      ? null
      : { code: "forbidden", reason: "seat_restricted", details: { requiredScope } };
  } catch (error) {
    const payload = unreadRosterPayload(error);
    if (payload.code === "internal") {
      recordMcpInternalFailure({ stage: "seat", error, ...place }, caller.captureException);
    }
    return payload;
  }
}

/**
 * The uniform result envelope: parsed `structuredContent` + a text mirror.
 * The mark goes first, so a reader of either copy meets it before the text it
 * is about, and the text block is the JSON of the same object. The JSON has
 * no indentation: a client that hands its model the text pays for every line
 * break and space, and every reader parses it.
 */
function structuredResult(structured: Record<string, unknown>, mark: OtherPartyText | null) {
  const marked =
    mark === null
      ? structured
      : { [OTHER_PARTY_TEXT_KEY]: { fields: [...mark.fields], rule: mark.rule }, ...structured };
  return {
    structuredContent: marked,
    content: [{ type: "text" as const, text: JSON.stringify(marked) }],
  };
}

/**
 * Stable, non-leaky in-band tool failure. The FIRST block is the
 * human-readable surface — prose only, no stability promise, and never an
 * internal ticket number; the LAST block is the machine-readable contract,
 * `{ error }` as JSON without indentation — always present, always
 * `toolErrorEnvelopeSchema`-parseable, read back with `toolErrorEnvelopeOf`.
 */
function errorResult(
  ctx: Pick<ToolContext, "locale" | "credential">,
  toolName: string,
  error: ToolErrorPayload,
  display?: ToolDisplayText,
) {
  // The wording follows the connection's realm (`renderToolError`); the
  // envelope below is the same on both faces.
  const text = renderToolError(ctx.locale, error, {
    toolName,
    display,
    face: ctx.credential.realm,
  });
  return {
    content: [
      { type: "text" as const, text },
      { type: "text" as const, text: JSON.stringify({ error }) },
    ],
    isError: true,
  };
}

/** How many issues of one output-contract break are named before the rest are counted. */
const MAX_OUTPUT_ISSUES_NAMED = 20;

/**
 * What is recorded when a result does not pass its `outputSchema`: which
 * declared field, and which kind of failure — never the validator's own
 * message. Zod quotes what it was given (an unknown key by name, and a
 * record's key in the path), and what it was given here is the handler's
 * result, which is somebody's data. So the place is the top-level field the
 * tool declares, with list positions; any deeper key is written `*`, because
 * a key under a record is data and the path cannot tell the two apart.
 * Anything that is not a `ZodError` — a refinement that threw — is the
 * thrower's own error and is recorded as it is.
 */
function outputContractBreak(error: unknown, outputSchema: ZodRawShape): unknown {
  if (!(error instanceof ZodError)) return error;
  const named = error.issues.slice(0, MAX_OUTPUT_ISSUES_NAMED).map(({ code, path }) => {
    const [field, ...deeper] = path;
    const head = typeof field === "string" && Object.hasOwn(outputSchema, field) ? field : "*";
    const tail = deeper.map((key) => (typeof key === "number" ? `[${key}]` : ".*")).join("");
    return `${code} at ${path.length === 0 ? "the result" : head + tail}`;
  });
  const more = error.issues.length - named.length;
  return new Error(
    `the result does not pass the output schema: ${named.join("; ")}${more > 0 ? ` (and ${more} more)` : ""}`,
  );
}

/** Each field names the actor only when the connection did not supply one. */
export const CONNECTED_PERSON_ID =
  "Your person ID comes from a personal connection. A lookup cannot replace it.";
export const MEMBER_PERSON_ID =
  "With a company key, ask the company for the acting member ID. No tool lists all members.";

/**
 * What the listing appends to the description of a subject field that the
 * tool's own schema requires. One sentence for every such field, because the
 * same fact holds for each: {@link withBoundPerson} fills it.
 */
export const BOUND_PERSON_SENTENCE =
  "Leave this out on a connection bound to a person: the server then uses that person.";

/**
 * The subject field of a tool whose own input schema requires it, or `null`:
 * a tool with no subject, or one whose schema already lets the person be left
 * out (`match`, `get_candidate_evaluation`) and says so in its own words.
 */
export function requiredPersonField(tool: AnyToolDefinition): string | null {
  if (!declaresSubject(tool.subject) || tool.subject.binding === "none") return null;
  const schema = tool.inputSchema[tool.subject.field];
  if (schema === undefined || z.safeParse(schema, undefined).success) return null;
  return tool.subject.field;
}

/**
 * The input schema a client is shown and the SDK validates a call against.
 * It is the tool's own schema with one difference: a subject field the tool
 * requires is listed as optional, with {@link BOUND_PERSON_SENTENCE} after its
 * description. The SDK validates before the wrapper runs, so a field listed
 * as required would be refused before the server could look at the
 * credential that answers it. The tool's own schema keeps the field required:
 * the wrapper holds the filled input to it ({@link missingPersonError}), and
 * the handler's input type is unchanged.
 *
 * One registered schema per tool, whoever calls it. The listing of a
 * connection bound to a person leaves the field out afterwards
 * (`listed-surface.ts`); the sentence is for a connection bound to nobody,
 * which is listed the field and may be given a person-bound credential later.
 */
function listedInputSchema(tool: AnyToolDefinition): ZodRawShape {
  const shape = tool.inputSchema;
  const field = requiredPersonField(tool);
  if (field === null) return shape;
  const schema = shape[field] as z.ZodType;
  const description = [schema.description, BOUND_PERSON_SENTENCE].filter(Boolean).join(" ");
  // Described first and made optional second, so the listed property keeps
  // the key order it had while it was required.
  return { ...shape, [field]: schema.describe(description).optional() };
}

/**
 * What a call that left out a subject field its tool requires is answered
 * with, when no bound person stood in for it: the SDK's own input validation
 * error for that field, in the SDK's words, as if the listed schema still
 * required it.
 */
class MissingPersonError extends ProtocolError {}

function missingPersonError(tool: AnyToolDefinition, field: string): MissingPersonError {
  const result = z.safeParse(z.object({ [field]: tool.inputSchema[field] as z.ZodType }), {});
  const issues = result.success
    ? `${field}: Invalid input`
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ");
  return new MissingPersonError(
    ProtocolErrorCode.InvalidParams,
    `Input validation error: Invalid arguments for tool ${tool.name}: ${issues}`,
  );
}

/** By tool, not by shape: two tools may share one shape and serve different realms. */
const listedOutputSchemas = new WeakMap<AnyToolDefinition, ZodRawShape>();

/**
 * The output schema a client is shown and the SDK validates a result against.
 * It is the tool's own schema, and for a tool whose result can hold the other
 * party's text on a realm it serves, the mark as an optional first field
 * (`other-party-text.ts`). Optional because the listing is not built per
 * credential: the same tool carries the mark on one realm and not on the
 * other. The tool's own schema and its handler's type never hold the field,
 * and a tool that defines it is refused here. A starting read also gets
 * the optional display dictionary, outside the handler's data.
 */
function listedOutputSchema(tool: AnyToolDefinition): ZodRawShape {
  const shape = tool.outputSchema;
  const known = listedOutputSchemas.get(tool);
  if (known !== undefined) return known;
  if (Object.hasOwn(shape, OTHER_PARTY_TEXT_KEY)) {
    throw new Error(
      `tool ${tool.name}: the output schema defines ${OTHER_PARTY_TEXT_KEY}, which the registry adds itself`,
    );
  }
  const realms: CredentialRealm[] =
    tool.realm === "both" ? ["candidate", "employer"] : [tool.realm];
  const carries = realms.some(
    (realm) => otherPartyTextFieldsOnce(shape, otherPartyOf(realm)).length > 0,
  );
  if (tool.kind === "read" && tool.screenLabels && Object.hasOwn(shape, "screenLabels")) {
    throw new Error(`tool ${tool.name}: screenLabels is supplied by the registry`);
  }
  const payload =
    tool.kind === "read" && tool.screenLabels
      ? { ...shape, screenLabels: screenLabelsSchema }
      : shape;
  const listed = carries
    ? { [OTHER_PARTY_TEXT_KEY]: otherPartyTextSchema.optional(), ...payload }
    : payload;
  listedOutputSchemas.set(tool, listed);
  return listed;
}

/**
 * The longest tool description the registry accepts, in UTF-8 bytes. It is
 * the shortest cut observed on a client that gives descriptions to its model,
 * and the same number as the limit of the server instructions
 * (`instructions.ts`), so both texts share a limit. What lies beyond the
 * cut does not reach the AI, and the server cannot tell which client reads.
 */
export const TOOL_DESCRIPTION_MAX_BYTES = 2048;
const FIRST_SENTENCE_MAX_BYTES = 200;

/** What the SDK is handed about a tool at registration: the listed surface and the two shapes. */
function sdkToolConfig(tool: AnyToolDefinition) {
  const descriptionBytes = Buffer.byteLength(tool.description, "utf8");
  if (descriptionBytes > TOOL_DESCRIPTION_MAX_BYTES) {
    throw new Error(
      `tool ${tool.name}: the description is ${descriptionBytes} bytes, over the limit of ${TOOL_DESCRIPTION_MAX_BYTES}; a client may cut what lies beyond it`,
    );
  }
  // Keep periods inside field paths and decimal numbers in the opening.
  const stop = tool.description.search(/[.!?](?=\s|$)/);
  const openingBytes =
    stop < 0 ? descriptionBytes : Buffer.byteLength(tool.description.slice(0, stop + 1), "utf8");
  if (openingBytes > FIRST_SENTENCE_MAX_BYTES) {
    throw new Error(
      `tool ${tool.name}: the first sentence is ${openingBytes} bytes, over the limit of ${FIRST_SENTENCE_MAX_BYTES}`,
    );
  }
  return {
    title: tool.title,
    description: tool.description,
    // The two field maps go to the SDK as they are, a form that it marks
    // deprecated: only in this form does it refuse a field that is no zod
    // schema at registration, which `registerToolForCheck` relies on.
    inputSchema: listedInputSchema(tool) as Record<string, z.ZodType>,
    outputSchema: listedOutputSchema(tool) as Record<string, z.ZodType>,
    annotations: tool.annotations,
  };
}

/**
 * Hand `tool` to the SDK exactly as {@link registerProductTool} does, on a
 * server nobody will connect, with a handler that is never called. The SDK
 * decides at registration whether the two schemas are shapes it can work
 * with, and throws when they are not; this lets a caller meet that refusal
 * before the real composition does, without recognising a schema value itself.
 */
export function registerToolForCheck(scratch: McpServer, tool: AnyToolDefinition): void {
  scratch.registerTool(tool.name, sdkToolConfig(tool), async () => ({ content: [] }));
}

/**
 * Register one tool definition on an `McpServer` with the uniform wrapper
 * (module doc). The SDK validates the listed input schema
 * ({@link listedInputSchema}) before the wrapper runs and re-validates
 * `structuredContent` against the listed output schema
 * ({@link listedOutputSchema}) after it (both surface Zod issues); the wrapper
 * adds the one spelling of ids (`uuid-input.ts`), the
 * bound person where the call left the person out ({@link withBoundPerson}),
 * the refine step, the employer published-job check, and the stable error
 * mapping.
 */
export function registerProductTool(
  server: McpServer,
  tool: AnyToolDefinition,
  ctx: ToolContext,
  beginActivity?: () => ToolContext["activity"],
): void {
  const uuidFields = uuidInputPlan(tool.inputSchema);
  const personField = requiredPersonField(tool);
  // Read from the schema once, here, and never from a result: the same tool
  // answers one realm with the same mark on every call.
  const mark = otherPartyTextFor(tool.outputSchema, ctx.credential.realm);
  // The list convention (ADR-0073): a tool that takes `cursor` and returns
  // `nextCursor`. Each of its cursors is bound to the call that issued it.
  const bindsCursor = "cursor" in tool.inputSchema && "nextCursor" in tool.outputSchema;
  server.registerTool(
    tool.name,
    // The one description of a tool the SDK is given; `registerToolForCheck` hands over the same.
    sdkToolConfig(tool),
    async (args: Record<string, unknown>) => {
      const resultError = (error: ToolErrorPayload, display?: ToolDisplayText) =>
        errorResult(ctx, tool.name, error, display);
      // Every `internal` this wrapper answers is recorded once
      // (`internal-failure.ts`): here, except the seat read's, which records
      // its own because the REST entrance asks it too.
      const place = { toolName: tool.name };
      const record = (stage: McpInternalFailureStage, error: unknown) => {
        recordMcpInternalFailure({ stage, error, ...place }, ctx.captureException);
      };
      const internal = (stage: McpInternalFailureStage, error: unknown) => {
        record(stage, error);
        return resultError({ code: "internal" });
      };
      let input: Record<string, unknown>;
      try {
        // Everything below — the refine step, the persona check, the roster
        // reads, the published-job resolver and the handler — reads ids in
        // lower case only.
        const spelled = withBoundPerson(tool, lowercaseUuidInput(uuidFields, args), ctx.credential);
        // Only an unbound credential can still lack a person its tool
        // requires. On a `required` tool it is refused `binding_required`
        // below whatever it passed, so the refine step is not shown an input
        // without its person; on any other tool the call is the caller's bug.
        const unnamed = personField !== null && spelled[personField] === undefined;
        if (unnamed && tool.subject.binding !== "required") {
          throw missingPersonError(tool, personField);
        }
        input = unnamed || tool.refineInput === undefined ? spelled : tool.refineInput(spelled);
      } catch (err) {
        // Caller bugs (ZodError from refineInput, the missing person above)
        // propagate: the SDK maps them to an isError result carrying the
        // issues, which are safe to show.
        // Anything else a refineInput throws is a server bug and receives the
        // stable non-leaky message, never a raw SDK passthrough.
        if (err instanceof ZodError || err instanceof MissingPersonError) throw err;
        return internal("input", err);
      }
      // Authorization is the credential (ADR-0105): scope, then persona
      // binding, then the seat. The first two are comparisons against the
      // resolved credential; the roster is read at most once per call — a
      // bound employer credential's own seat, or the person an unbound key
      // names on an `ifBoundElseMember` tool, never both. No
      // existence oracle either way; `details` carries only the static
      // required-scope string.
      const requiredScope = requiredScopeForTool(tool);
      if (!hasApiScope(ctx.credential.scopes, requiredScope)) {
        return resultError({
          code: "forbidden",
          reason: "insufficient_scope",
          details: { requiredScope },
        });
      }
      const refusal = personaRefusal(tool, input, ctx.credential);
      if (refusal !== undefined) {
        // The pure check holds no error to hand on, so its one `internal` —
        // a definition without a usable subject declaration — is named here.
        return refusal.code === "internal"
          ? internal("subject", new Error("the tool carries no usable subject declaration"))
          : resultError(refusal);
      }
      // Ordered after the persona check for the reason the roster fence is: a
      // bound credential naming somebody else hears `persona_mismatch`, the
      // true cause, before any roster fact.
      const seat = await seatRefusal(ctx, tool.evaluatorSeat === true, requiredScope, place);
      if (seat !== null) return resultError(seat);
      if (tool.subject.binding === "ifBoundElseMember") {
        // The roster fence — the arm of the same decision that needs
        // a database, so it sits beside the pure one rather than inside it.
        // Ordered AFTER: a bound credential must hear `persona_mismatch`, the
        // true cause, and never a roster fact. The wildcard exempts nobody
        // here either: it grants scopes, not a person.
        const subject = subjectOf(tool.subject, input);
        if (subject !== undefined) {
          const notMember = await subjectMembershipRefusal(ctx, subject, requiredScope);
          if (notMember !== null) {
            if (notMember.code === "internal") {
              record("membership", unreadMembershipCauses.get(notMember));
            }
            return resultError(notMember);
          }
        }
      }
      // A cursor is good only for the call that issued it: this tool, this
      // caller and these arguments, apart from the page size. The call is read
      // from the input as the handler receives it, so a call that left the
      // bound person out and one that named them are the same call. The
      // handler is handed the cursor it issued itself.
      const cursorCall = bindsCursor
        ? listCursorCall(tool.name, input, {
            ...ctx.viewer,
            personId: ctx.credential.personId,
          })
        : undefined;
      if (cursorCall !== undefined && typeof input.cursor === "string") {
        try {
          input = { ...input, cursor: unbindListCursor(cursorCall, input.cursor) };
        } catch {
          return resultError({ code: "refused", reason: "invalid_cursor" });
        }
      }
      // One transport can carry a batch of independently authorized tool calls.
      const activity = beginActivity?.();
      const profiles: ReturnedProfile[] | undefined =
        tool.kind === "read" &&
        ctx.credential.realm === "employer" &&
        ctx.profileGpc === false &&
        hasExtension(anonymousProfileReturnSlot)
          ? []
          : undefined;
      let output: Record<string, unknown>;
      try {
        if (
          tool.kind === "write" &&
          tool.publishedJob !== undefined &&
          ctx.credential.realm === "employer"
        ) {
          // The employer-realm published-job rule: the resolver may resolve
          // identity first (its typed refusal surfaces verbatim), then the
          // job it names must be published in the caller's own organization.
          // The organization is the credential's own — an employer credential
          // always has one, and `employerViewer` is the single choke that
          // says so. A write on an agreed-terms seat names no job and passes.
          const jobId = await tool.publishedJob(input, ctx);
          const { organizationId } = employerViewer(ctx.viewer);
          if (
            jobId !== null &&
            !(await jobPublishedInOrganization(ctx.db, organizationId, jobId))
          ) {
            return resultError({ code: "refused", reason: "job_not_published" });
          }
        }
        output = await tool.handler(
          input,
          profiles
            ? { ...ctx, activity, stageProfile: (profile) => profiles.push(profile) }
            : activity
              ? { ...ctx, activity }
              : ctx,
        );
      } catch (err) {
        // The single invalid-cursor mapping: every paged list tool's
        // malformed/vanished token surfaces as the same stable, non-leaky
        // refusal and `refused`/`invalid_cursor` envelope, the one a cursor
        // of another call got above. Tools never catch `InvalidCursorError`
        // themselves.
        if (err instanceof InvalidCursorError) {
          return resultError({ code: "refused", reason: "invalid_cursor" });
        }
        // A deliberate refusal: a version conflict, an unknown person.
        // The payload/display metadata drives localized text;
        // payload-less errors safely fall back to plain `refused` and never
        // expose Error.message.
        if (err instanceof ToolRefusedError) {
          // A refusal carrying `internal` marks a state that should not
          // occur: answered as the handler wrote it, and recorded like any
          // other failure. When the payload is one the roster read answered
          // and the handler threw on, the record is that read's own error.
          if (err.payload?.code === "internal") {
            if (unreadMembershipCauses.has(err.payload)) {
              record("membership", unreadMembershipCauses.get(err.payload));
            } else record("handler", err);
          }
          return resultError(err.payload ?? { code: "refused" }, err.display);
        }
        // Anything else is a server-side failure: stable message, no stack,
        // no database detail, no existence oracle.
        return internal("handler", err);
      }
      // Going out, the handler's cursor is bound to this call. A `null` — the
      // final page — stays `null`.
      const issued: unknown = output?.nextCursor;
      if (cursorCall !== undefined && typeof issued === "string") {
        output = { ...output, nextCursor: bindListCursor(cursorCall, issued) };
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = z.object(tool.outputSchema).parse(output);
      } catch (err) {
        // Any output-schema failure is a server bug, not caller input. Zod
        // refinements/transforms may throw non-Zod exceptions; fail those
        // closed here too so the SDK never surfaces their raw Error.message.
        return internal("output", outputContractBreak(err, tool.outputSchema));
      }
      try {
        const payload =
          tool.kind === "read" && tool.screenLabels
            ? { ...parsed, screenLabels: tool.screenLabels }
            : parsed;
        const result = structuredResult(payload, mark);
        if (profiles?.length) {
          const { organizationId, viewerToken } = employerViewer(ctx.viewer);
          const occurredAt = new Date().toISOString();
          for (const profile of profiles) {
            // Staff may have expressed interest before joining the company.
            if ("personToken" in profile && sameUuid(profile.personToken, viewerToken)) continue;
            announceAnonymousProfileReturn({
              ...profile,
              channel: "mcp",
              organizationId,
              occurredAt,
            });
          }
        }
        if (
          tool.kind === "read" &&
          tool.name ===
            (ctx.credential.realm === "candidate" ? "get_candidate_profile" : "get_job_posting")
        )
          activity?.announce("read");
        return result;
      } catch {
        // A result that passed its schema and still cannot be written as JSON
        // (a value that contains itself, under an untyped field). The
        // runtime's own message names the key it stopped at, which is the
        // result's data, so the record says only what happened.
        return internal("output", new Error("the result cannot be written as JSON"));
      }
    },
  );
}
