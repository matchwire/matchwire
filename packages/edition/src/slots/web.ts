import { getExtensionBundle } from "../registry";
import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

/**
 * One form intent an EE module adds to a route's action. `TArgs` and `TResult`
 * are declared per slot, by the route that reads it: what the route hands over
 * (some routes have no organization, some name the form field differently) and
 * what its action may return are the route's own, so nothing here names a
 * request or a response type. A handler returns plain objects or a standard
 * `Response` — never a class instance the route would have to recognise with
 * `instanceof`, which fails across duplicate module copies.
 *
 * `handle` is a function PROPERTY on purpose: a method signature is checked
 * bivariantly, which would let a handler that needs more than the slot's
 * `TArgs` register without a type error.
 */
export interface RouteIntent<TArgs, TResult> {
  /** The form's intent value this entry answers. */
  readonly intent: string;
  readonly handle: (args: TArgs) => Promise<TResult>;
}

/**
 * Check the whole bundle before any lookup: an entry the core would shadow, or
 * one a sibling shadows, is a registration that looks accepted and is never
 * called — refuse it on every read rather than only when its name comes up.
 */
function assertRouteIntents(
  slotId: string,
  bundle: readonly unknown[],
  coreIntents: readonly string[],
): void {
  const seen = new Set<string>();
  // `entries()` visits holes too; `forEach` would skip a sparse slot unchecked.
  for (const [index, item] of bundle.entries()) {
    const candidate = item as Partial<RouteIntent<unknown, unknown>> | null | undefined;
    if (
      candidate === null ||
      typeof candidate !== "object" ||
      typeof candidate.intent !== "string" ||
      candidate.intent === "" ||
      typeof candidate.handle !== "function"
    ) {
      throw new Error(
        `Route-intent slot "${slotId}" carries a malformed entry (item ${index}) — ` +
          "each entry is { intent: non-empty string, handle: function }.",
      );
    }
    if (coreIntents.includes(candidate.intent)) {
      throw new Error(
        `Route-intent slot "${slotId}" registers "${candidate.intent}", which the route ` +
          "already handles itself — the core branch would shadow it and it would never run.",
      );
    }
    if (seen.has(candidate.intent)) {
      throw new Error(
        `Route-intent slot "${slotId}" registers "${candidate.intent}" twice — an intent ` +
          "takes exactly one handler.",
      );
    }
    seen.add(candidate.intent);
  }
}

/**
 * The registered entry for `intent`, or `undefined` when there is none — the
 * route then continues to its own unknown-intent answer, exactly as community
 * does with the empty bundle. `intent` is taken as the form gave it (a missing
 * field or a file is simply not an intent). `coreIntents` are the names the
 * route's own branches answer.
 *
 * Throws on a bundle that could not be honoured as registered: a duplicate
 * name, a name the route itself handles, or a malformed entry. Hard-errors
 * before `loadEdition()` like every other read.
 */
export function findRouteIntent<TArgs, TResult>(
  slot: ExtensionBundleSlot<RouteIntent<TArgs, TResult>>,
  intent: unknown,
  coreIntents: readonly string[],
): RouteIntent<TArgs, TResult> | undefined {
  const bundle = getExtensionBundle(slot);
  assertRouteIntents(slot.id, bundle, coreIntents);
  if (typeof intent !== "string") return undefined;
  return bundle.find((entry) => entry.intent === intent);
}

/**
 * What the organization settings' authentication tab hands an added intent:
 * the request, the posted form, the organization the administrator is
 * signed in to (already gated by the route), and the request's translator —
 * named by shape, `(key, values?) => string`, as `OrgSigninRefusalTextArgs`
 * names it — which reads the keys of the module's own namespaces.
 */
export interface OrgAuthIntentArgs {
  readonly request: Request;
  readonly formData: FormData;
  readonly organizationId: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/**
 * What an added intent answers, whichever route's bundle it is in: the two
 * shapes a route's own action answers with — a refusal sentence, or a
 * completion naming the intent that completed. Plain objects only; the
 * route decides the status code (a refusal becomes its 400), so that
 * decision has one home. The one home of the two shapes: the authentication
 * tab's and the report's slots answer this type by alias, and the members
 * tab's takes its refusal from here.
 *
 * A completion may carry further fields under names the module owns — a
 * value shown once, right after the intent that produced it, which only the
 * module's own card reads. It never carries `error` — not even the key with
 * `undefined` in it: the route reads a refusal by the key's PRESENCE alone,
 * so a completion holding it would answer 400 with no sentence.
 * The refusal shape names `ok` as absent for the same reason, so an object
 * holding both is neither shape and is refused by the type.
 */
export type RouteIntentResult =
  | { readonly error: string; readonly ok?: never }
  | {
      readonly ok: true;
      readonly intent: string;
      readonly error?: never;
      readonly [field: string]: unknown;
    };

/** What an added intent of the authentication tab answers: the two shapes, by alias. */
export type OrgAuthIntentResult = RouteIntentResult;

/**
 * The intents a module adds to the authentication tab's action beyond the
 * tab's own branches: the form intents of the cards it puts on the tab.
 * Community registers nothing, and an intent no entry names stays the tab's
 * usual unknown-intent 400.
 */
export const orgAuthIntentSlot: ExtensionBundleSlot<
  RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult>
> = declareExtensionSlot("org-auth-intents");

/**
 * What the employer report hands an added intent: the request, the posted
 * form, the organization the staff member is signed in to (already gated by
 * the route), the viewer — a setting a module keeps per person is written to
 * the person's own row — and the request's translator, named by shape as
 * `OrgAuthIntentArgs` names it. The report's form names its intent field
 * `_action`; an entry's `intent` is matched against that field's value.
 */
export interface ReportIntentArgs {
  readonly request: Request;
  readonly formData: FormData;
  readonly organizationId: string;
  readonly personId: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/** What an added intent of the employer report answers: the two shapes, by alias. */
export type ReportIntentResult = RouteIntentResult;

/**
 * The intents a module adds to the employer report's action beyond the
 * report's own branch: the form intents of what it puts in the report's
 * market section. The action asks this bundle before its own branch, so a
 * broken registration stops the first post. Community registers nothing,
 * and an intent no entry names stays the report's usual unknown-intent 400.
 */
export const reportIntentSlot: ExtensionBundleSlot<
  RouteIntent<ReportIntentArgs, ReportIntentResult>
> = declareExtensionSlot("report-intents");

/**
 * What the organization settings' members tab hands an added intent: the
 * request, the posted form, the organization the administrator is signed in
 * to (already gated by the route), and the request's translator, named by
 * shape as `OrgAuthIntentArgs` names it. Whom the intent is about is the
 * module's own field in the form, and the module's to check: the route
 * vouches for the administrator and the organization, and for nothing the
 * form says.
 */
export interface OrgMembersIntentArgs {
  readonly request: Request;
  readonly formData: FormData;
  readonly organizationId: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/**
 * What an added intent of the members tab answers: the shared refusal, or a
 * completion that names its intent and carries `note` — the sentence the
 * page says in its completion toast, in the reader's language, as it says
 * one for each of its own verbs. The members tab's added intents are sent
 * from a row's menu, which has closed by the time the answer lands, so the
 * sentence travels in the answer and the page says it. The page passes on
 * these three fields and no other: no fragment is there to read one.
 */
export type OrgMembersIntentResult =
  | Extract<RouteIntentResult, { readonly error: string }>
  | {
      readonly ok: true;
      readonly intent: string;
      readonly note: string;
      readonly error?: never;
    };

/**
 * The intents a module adds to the members tab's action beyond the tab's
 * own branches: the form intents of the item it puts in a member row's menu
 * (`orgMembersRowMenuPoint`, ./web-fragments.ts). The action asks this
 * bundle before its own branches, after its administrator gate, so a broken
 * registration stops the first post. Community registers nothing, and an
 * intent no entry names stays the tab's usual unknown-intent 400.
 */
export const orgMembersIntentSlot: ExtensionBundleSlot<
  RouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult>
> = declareExtensionSlot("org-members-intents");

/**
 * What the staff sign-in screen's identify step hands an added intent: the
 * request, the posted form, the address the step validated — trimmed, and
 * past the identify step's own Origin and shape checks, which the action
 * runs for an added intent exactly as for its own, so an entry decides from
 * the address and never re-checks it — and the request's translator, named
 * by shape as `OrgAuthIntentArgs` names it. No organization: nobody is
 * signed in yet, and the sign-in action has none.
 */
export interface OrgSigninIntentArgs {
  readonly request: Request;
  readonly formData: FormData;
  readonly email: string;
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string;
}

/**
 * What an added intent of the sign-in screen answers: one of the step
 * values the screen's own action answers with — stay on the identify step
 * with a sentence, which the route answers as its 400, or go on to the
 * password step with the address. Plain objects; the route decides the
 * status code. Not `RouteIntentResult`: this action has no completion
 * shape, its screen draws from `step` alone.
 */
export type OrgSigninIntentResult =
  | { readonly step: "identify"; readonly error: string }
  | { readonly step: "password"; readonly email: string };

/**
 * The intents a module adds to the staff sign-in screen's identify step
 * beyond the step's own branch. Every entry is a submit of the identify
 * form: the action runs the identify step's Origin and address checks first
 * and hands the entry the validated address. Community registers nothing,
 * and an intent no entry names falls through to the password arm's own
 * input validation, as it always did.
 */
export const orgSigninIntentSlot: ExtensionBundleSlot<
  RouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult>
> = declareExtensionSlot("org-signin-intents");
