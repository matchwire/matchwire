import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { getDb, getOrganization } from "@matchwire/db";
import {
  findRouteIntent,
  orgAuthBeforeProviderDeleteSlot,
  orgAuthIntentSlot,
  orgAuthPoliciesPoint,
  orgAuthProvisioningPoint,
  orgAuthRefusalTextPoint,
  runBeforeWriteHooks,
} from "@matchwire/edition";
import { UUID_PATTERN } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { data, Form, type ShouldRevalidateFunction, useNavigate } from "react-router";
import { staffOnboardingLocationAfterPost } from "../auth/return-to.server";
import { samlAcsUrl, samlSpMetadataUrl } from "../auth/staff-saml.server";
import {
  deleteStaffSsoProvider,
  listStaffSsoProviders,
  type RegisterStaffSsoProviderResult,
  registerStaffSsoProvider,
  type StaffSsoProviderListItem,
} from "../auth/staff-sso.server";
import { getStaffAuth, STAFF_AUTH_BASE_PATH } from "../auth/staff.server";
import { FragmentPoint, webFragmentData } from "../components/fragment-point";
import { orgActionErrorLabel } from "../components/org-action-labels";
import { OrgForbidden } from "../components/org-labels";
import { OrgPageFrame } from "../components/org-page-frame";
import { PolicySwitchRow } from "../components/policy-switch-row";
import { LIST_FRAME_PROPS } from "../components/ui/answer-leave-focus";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { Chip } from "../components/ui/chip";
import { Confirm } from "../components/ui/confirm";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { EmptyState } from "../components/ui/empty-state";
import { Field } from "../components/ui/field";
import { FormErrorSummary, type FormErrorSummaryItem } from "../components/ui/form-error-summary";
import { Input, Textarea } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { loadWebFragment, webFragmentText } from "../edition-web-fragment.server";
import { getInstance } from "../i18n/i18next.server";
import { landingOptions } from "../components/landing-focus";
import { shouldRevalidateIgnoringSettings } from "../lib/settings-revalidate";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import { requireOrgAdmin, setStaffTwoFactorPolicy } from "../org.server";
import type { Route } from "./+types/org-auth";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The authentication tab: how staff sign in, told as one story — the
 * organization 2FA requirement, single sign-on (the registered-IdP list plus
 * a modal-launched registration, ADR-0098), and the two cards a loaded
 * module puts right after it, at the points `org-auth.policies` (its own
 * policies, with the intents it registers in `orgAuthIntentSlot` and the
 * check it registers before an IdP's deletion) and `org-auth.provisioning`
 * (its own joiner-and-leaver synchronisation, on the same intents slot).
 * The policies are standing ON/OFF settings, so each is one §8 Switch that
 * saves the moment it is pressed (the delegation ledger's and job
 * conditions' shape) — no checkbox, no save button, no no-JS leg; the IdP
 * verbs keep their forms.
 * Registration is the SERVER-side path — the plugin's own HTTP management
 * endpoints stay disabled — and the client secret is write-only: it never
 * renders again after the modal form submits. SAML rows carry no secret;
 * their IdP-side setup values (SP metadata URL, ACS URL) are public and
 * list openly.
 */

interface SsoProviderView {
  id: string;
  providerId: string;
  type: StaffSsoProviderListItem["type"];
  issuer: string;
  domain: string;
  clientId: string;
  /** What the admin pastes into the IdP — the ACS (reply) URL for SAML
   * rows, the OIDC redirect URI for everything else. */
  acsOrCallbackUrl: string;
  spMetadataUrl: string;
  createdAt: string;
}

function acsOrCallbackUrlFor(
  origin: string,
  providerId: string,
  type: StaffSsoProviderListItem["type"],
): string {
  return type === "saml"
    ? samlAcsUrl(origin, providerId)
    : `${origin}${STAFF_AUTH_BASE_PATH}/sso/callback/${providerId}`;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { t } = getInstance(context);
  const metaTitle = t("org:auth.metaTitle");
  const gate = await requireOrgAdmin(request);
  if (!gate.ok) {
    return data(
      {
        // The refusal names itself in the tab, as every staff 403 does.
        metaTitle: t("common:forbidden.metaTitle"),
        forbidden: gate.reason,
        organizationId: gate.organizationId,
        providers: [] as SsoProviderView[],
        twoFactor: null,
      } as const,
      {
        status: 403,
      },
    );
  }
  const origin = new URL(request.url).origin;
  const providers = await listStaffSsoProviders(getDb(), gate.context.organizationId);
  const organization = await getOrganization(getDb(), gate.context);
  const twoFactor = {
    required: organization.requireStaffTwoFactor,
    // Whether the VIEWER would be held by the requirement they can switch
    // on: the gate's own condition (`requireStaffSession`), so the note under
    // the switch speaks to exactly the person the next read would move.
    viewerUnregistered: isUnregisteredForTwoFactor(gate.session),
  };
  return {
    metaTitle,
    forbidden: null,
    twoFactor,
    // What the module's two cards after the single sign-on card render from
    // — nothing in a build without one. The second card's `load` also gets
    // the page's origin, so an address it draws stands beside the IdP-side
    // addresses on the same one.
    ...(await loadWebFragment(orgAuthPoliciesPoint, {
      organizationId: gate.context.organizationId,
    })),
    ...(await loadWebFragment(orgAuthProvisioningPoint, {
      organizationId: gate.context.organizationId,
      origin,
    })),
    providers: providers.map(
      (provider): SsoProviderView => ({
        id: provider.id,
        providerId: provider.providerId,
        type: provider.type,
        issuer: provider.issuer,
        domain: provider.domain,
        clientId: provider.clientId,
        acsOrCallbackUrl: acsOrCallbackUrlFor(origin, provider.providerId, provider.type),
        spMetadataUrl: samlSpMetadataUrl(origin, provider.providerId),
        createdAt: provider.createdAt.toISOString(),
      }),
    ),
  } as const;
}

/** Render the registration refusal at the request-bound route boundary —
 * literal t() calls so every key stays statically extractable. */
function registerErrorLabel(
  t: (key: string) => string,
  reason: Extract<RegisterStaffSsoProviderResult, { ok: false }>["reason"],
): string {
  const labels = {
    invalid_domain: t("org:sso.errors.invalidDomain"),
    invalid_client: t("org:sso.errors.invalidClient"),
    invalid_entra_tenant: t("org:sso.errors.invalidEntraTenant"),
    invalid_metadata: t("org:sso.errors.invalidMetadata"),
    metadata_missing_certificate: t("org:sso.errors.metadataMissingCertificate"),
    domain_registered: t("org:sso.errors.domainRegistered"),
  } satisfies Record<Extract<RegisterStaffSsoProviderResult, { ok: false }>["reason"], string>;
  return labels[reason];
}

export async function action({ request, context }: Route.ActionArgs) {
  const { t } = getInstance(context);
  const gate = await requireOrgAdmin(request);
  if (!gate.ok) {
    return data({ error: t("org:errors.adminOnly") }, { status: 403 });
  }
  const form = await request.formData();
  const intent = form.get("intent");
  // The module's own intents first, so the bundle is checked on every post:
  // a registration the branches below would shadow stops the first action.
  const added = findRouteIntent(orgAuthIntentSlot, intent, CORE_INTENTS);
  if (added !== undefined) {
    const result = await added.handle({
      request,
      formData: form,
      organizationId: gate.context.organizationId,
      t,
    });
    if ("error" in result) return data(result, { status: 400 });
    return result;
  }
  if (intent === "set-2fa-policy") {
    const required = form.get("required") === "on";
    const result = await setStaffTwoFactorPolicy(gate.context, { required });
    if ("error" in result) {
      return data({ error: orgActionErrorLabel(t, result.error) }, { status: 400 });
    }
    // The submitter who just required what they have not registered is held
    // by the next loader read (the gate's redirect, D-170). The answer names
    // that destination so the page makes the move itself as a marked landing
    // (D-258) — the loader's redirect would arrive as an unmarked navigation
    // and read nothing on the onboarding page.
    const sentTo =
      required && isUnregisteredForTwoFactor(gate.session)
        ? staffOnboardingLocationAfterPost(request)
        : null;
    return sentTo === null
      ? { ok: true as const, intent: "set-2fa-policy" as const }
      : { ok: true as const, intent: "set-2fa-policy" as const, sentTo };
  }
  if (intent === "register") {
    const type = String(form.get("type") ?? "");
    const isNotProviderType = type !== "google" && type !== "entra" && type !== "saml";
    if (isNotProviderType) {
      return data({ error: t("org:errors.unknownAction") }, { status: 400 });
    }
    const origin = new URL(request.url).origin;
    const domain = String(form.get("domain") ?? "");
    // The empty check before the helper, field by field in the form's order
    // (D-216 (g), D-227): the helper's own refusals know no field, so an
    // empty value would come back as a shape refusal in the banner. The
    // first empty field is named; the screen puts the sentence under it.
    for (const field of SSO_FIELDS_BY_TYPE[type]) {
      if (String(form.get(field) ?? "").trim() === "") {
        return data({ error: t("org:sso.errors.required"), field }, { status: 400 });
      }
    }
    const anchors = {
      organizationId: gate.context.organizationId,
      registeredByUserId: gate.session.authUserId,
    };
    const result = await registerStaffSsoProvider(
      getStaffAuth(),
      type === "saml"
        ? {
            type,
            domain,
            metadataXml: String(form.get("metadataXml") ?? ""),
            origin,
            ...anchors,
          }
        : type === "entra"
          ? {
              type,
              domain,
              clientId: String(form.get("clientId") ?? ""),
              clientSecret: String(form.get("clientSecret") ?? ""),
              entraTenantId: String(form.get("entraTenantId") ?? ""),
              ...anchors,
            }
          : {
              type,
              domain,
              clientId: String(form.get("clientId") ?? ""),
              clientSecret: String(form.get("clientSecret") ?? ""),
              ...anchors,
            },
    );
    if (!result.ok) {
      return data({ error: registerErrorLabel(t, result.reason) }, { status: 400 });
    }
    return {
      ok: true as const,
      intent: "register" as const,
      registeredType: type === "saml" ? ("saml" as const) : ("oidc" as const),
      registeredDomain: domain.trim().toLowerCase(),
      acsOrCallbackUrl: acsOrCallbackUrlFor(origin, result.providerId, type),
      spMetadataUrl: samlSpMetadataUrl(origin, result.providerId),
    };
  }
  if (intent === "delete") {
    const id = String(form.get("id") ?? "");
    if (!UUID_PATTERN.test(id)) {
      return data({ error: t("org:sso.errors.notFound") }, { status: 400 });
    }
    // A loaded module may refuse the deletion before it happens (its own
    // policy, its own words); community registers nothing and never refuses.
    // A check that cannot complete rejects, and nothing is deleted.
    const verdict = await runBeforeWriteHooks(orgAuthBeforeProviderDeleteSlot, {
      organizationId: gate.context.organizationId,
      id,
    });
    if (!verdict.ok) {
      const sentence = webFragmentText(orgAuthRefusalTextPoint, { code: verdict.code, t });
      if (sentence === null) {
        // Every code a module's hook refuses with has its sentence in the
        // same module: none is the module's fault, and a wrong sentence is
        // worse than a stopped deletion.
        throw new Error(
          `The fragment at the text point "${orgAuthRefusalTextPoint.id}" has no sentence for ` +
            `the code "${verdict.code}" a hook of "${orgAuthBeforeProviderDeleteSlot.id}" ` +
            "refused the deletion with — the deletion is refused without one.",
        );
      }
      return data({ error: sentence }, { status: 400 });
    }
    const deleted = await deleteStaffSsoProvider(getStaffAuth(), {
      organizationId: gate.context.organizationId,
      id,
    });
    if (!deleted) {
      return data({ error: t("org:sso.errors.notFound") }, { status: 400 });
    }
    return { ok: true as const, intent: "delete" as const };
  }
  return data({ error: t("org:errors.unknownAction") }, { status: 400 });
}

/** The intents this action answers itself; a module's bundle cannot take one of these names. */
const CORE_INTENTS = ["set-2fa-policy", "register", "delete"];

/**
 * The two-factor gate's own condition (`requireStaffSession`): a session
 * without TOTP that an IdP did not authenticate. An SSO session passed the
 * organization's MFA policy at the IdP, so it is not "unregistered" here.
 */
function isUnregisteredForTwoFactor(session: {
  twoFactorEnabled: boolean;
  ssoAuthenticated: boolean;
}): boolean {
  return !session.twoFactorEnabled && !session.ssoAuthenticated;
}

/** The registration form's fields an empty submit is refused on, by name. */
type SsoField = "domain" | "entraTenantId" | "metadataXml" | "clientId" | "clientSecret";

/**
 * The fields each provider type sends, in the form's order (domain, tenant,
 * metadata, client id, client secret): the action checks them in this order
 * and the form draws exactly these.
 */
const SSO_FIELDS_BY_TYPE: Record<"google" | "entra" | "saml", ReadonlyArray<SsoField>> = {
  google: ["domain", "clientId", "clientSecret"],
  entra: ["domain", "entraTenantId", "clientId", "clientSecret"],
  saml: ["domain", "metadataXml"],
};

const SSO_FIELD_TEST_IDS: Record<SsoField, string> = {
  domain: "org-sso-domain",
  entraTenantId: "org-sso-entra-tenant",
  metadataXml: "org-sso-metadata",
  clientId: "org-sso-client-id",
  clientSecret: "org-sso-client-secret",
};

const ENTRY_CLASSES = "border-border-soft border-t py-4 first:border-t-0";

/**
 * The action's response shapes — the page's one fetcher rail is typed on it.
 * The last member is a module's intent completing: its name is the module's,
 * and the fields it carries beyond `ok` and `intent` are the module's card's
 * to read, so the page's show-once response is told apart by its own
 * fields, never by the intent's spelling.
 */
type SaveData =
  | { error: string; field?: SsoField }
  | {
      ok: true;
      intent: "register";
      registeredType: "saml" | "oidc";
      registeredDomain: string;
      acsOrCallbackUrl: string;
      spMetadataUrl: string;
    }
  | { ok: true; intent: "delete" }
  | { ok: true; intent: "set-2fa-policy"; sentTo?: string }
  | { ok: true; intent: string };

/** Where the policy answer sends the submitter it just put behind the gate, or null. */
function sentToOf(saved: SaveData | TransportFailed | undefined): string | null {
  return saved !== undefined && "sentTo" in saved && typeof saved.sentTo === "string"
    ? saved.sentTo
    : null;
}

/** The show-once response, told apart by its own fields. */
type RegisteredData = Extract<SaveData, { registeredType: unknown }>;
const isRegistered = (saved: object): saved is RegisteredData => "registeredType" in saved;

/** Namespace-prefixed literal t() calls — statically extractable outside a
 * component (the registerErrorLabel posture). */
function providerTypeLabel(t: (key: string) => string, type: SsoProviderView["type"]): string {
  return type === "google"
    ? t("org:sso.typeGoogle")
    : type === "entra"
      ? t("org:sso.typeEntra")
      : type === "saml"
        ? t("org:sso.typeSaml")
        : t("org:sso.typeCustom");
}

/**
 * The row's delete behind an inline two-step (D-197). An ACCEPTED dispatch
 * folds the question and the returned trigger wears the in-flight face
 * (D-253); an ignored one — another send in flight — keeps the question so
 * the press is not lost.
 */
function DeleteProviderControl({
  provider,
  submitSave,
  busy,
  sending,
}: {
  provider: SsoProviderView;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
  /** The rail's in-flight face (§8): every hand holds while any send runs. */
  busy: boolean;
  /** Whether the in-flight send is this row's delete: the returned trigger spins. */
  sending: boolean;
}) {
  const { t } = useTranslation("org");
  const [armed, setArmed] = useState(false);
  return (
    <Confirm
      variant="danger"
      armed={armed}
      onArmedChange={setArmed}
      trigger={
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          busy={sending}
          data-testid={`org-sso-delete-${provider.id}`}
        >
          {t("sso.deleteStart")}
        </Button>
      }
      question={
        <span data-testid="org-sso-delete-question">
          {t("sso.deleteConfirmQuestion", { domain: provider.domain })}
        </span>
      }
    >
      <Form
        method="post"
        className="inline-flex"
        onSubmit={(event) => {
          if (submitSave(event)) setArmed(false);
        }}
      >
        <input type="hidden" name="intent" value="delete" />
        <input type="hidden" name="id" value={provider.id} />
        <Button
          type="submit"
          size="sm"
          variant="danger"
          disabled={busy}
          data-testid={`org-sso-delete-submit-${provider.id}`}
        >
          {t("sso.deleteConfirm")}
        </Button>
      </Form>
    </Confirm>
  );
}

export default function OrgAuthPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("org");
  const ssoHeadingId = useId();
  const [addOpen, setAddOpen] = useState(false);
  const [providerType, setProviderType] = useState<"google" | "entra" | "saml">("google");
  // Every save rides the page's one fetcher rail (§1-6). The policy
  // switches send their payload the moment they are pressed (`submitPayload`,
  // no form, no no-JS leg — the Switch is a button that carries no value);
  // the IdP forms submit through `submitSave` and keep the plain post as
  // their no-JS leg (whose responses arrive through actionData below). The
  // side verbs confirm with ONE verb-specific completion toast each (their
  // own face-level dedupeKey) and the router's default revalidation
  // refreshes the lists and the switches. The show-once verb (register)
  // fires no toast — its on-page card is the completion surface, and a
  // completed register closes the add modal so the card is what the admin
  // lands on (the invite-modal shape). A module's intent completing is no
  // toast of this page's: the module's cards, handed the same rail, toast
  // their own. `busy` disables every switch while any save is in flight —
  // the page-wide mutual exclusion the rail already gives every other
  // control.
  const {
    data: saveData,
    busy,
    submitSave,
    submitPayload,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) => {
    if (isRegistered(saved)) {
      // Close on completion the same way a hand close does: the next open
      // starts from the default type either way.
      setAddOpen(false);
      setProviderType("google");
      return null;
    }
    return "ok" in saved
      ? saved.intent === "delete"
        ? { title: t("sso.deletedNote"), dedupeKey: "org-sso-providers-saved" }
        : saved.intent === "set-2fa-policy"
          ? { title: t("auth.twoFactorSaved"), dedupeKey: "org-2fa-policy-saved" }
          : null
      : null;
  });
  // The in-flight face (§8, D-253) of the IdP hands on the one rail: while a
  // send runs every hand is disabled and the ONE hand whose send it is wears
  // `busy` — the register button itself, or the delete trigger its folded
  // question returned to. Which hand was pressed is remembered from the
  // rail's acceptance and forgotten once the rail idles, so the Banner's
  // resend — nobody's press — spins only the Banner's own hand (D-360).
  // EVERY accepted send on the rail sets the key — the policy switch's and
  // a module's too, under keys no button reads. The policy switch is a
  // `Switch` with no seat for a spinner: pressed, it is unavailable without
  // one and keeps the focus through its own send.
  const { pressed, press } = usePressedHand(busy);
  const submitHand = (hand: string) => (event: FormEvent<HTMLFormElement>) => {
    const accepted = submitSave(event);
    if (accepted) press(hand);
    return accepted;
  };
  const sendHand = (hand: string) => (formData: FormData) => {
    const accepted = submitPayload(formData);
    if (accepted) press(hand);
    return accepted;
  };
  const submitTwoFactorPolicy = (required: boolean): void => {
    const formData = new FormData();
    formData.set("intent", "set-2fa-policy");
    // The action reads `required === "on"` — the checkbox's wire value, kept.
    formData.set("required", required ? "on" : "");
    sendHand("policy")(formData);
  };
  // A send cut off before the verdict keeps the add modal open with its fields
  // (D-248) — read before the forbidden face's early return (hook order).
  const sendFailed = useSendFailed(saveData ?? actionData);
  // The answer that put the submitter behind the gate names the onboarding
  // page: the page leaves as a marked landing so the destination's h1 is
  // read (D-258; the onboarding waiver's own shape). `shouldRevalidate` keeps
  // the loader's unmarked redirect from getting there first. The move waits
  // for the rail to go idle: the answer arrives while the shell's own
  // loaders still revalidate, and the rail's "saved" toast fires only on
  // idle — leaving earlier unmounts the page before it has said so (the
  // root's outlet outlives the page; the effect does not). This leans on
  // `useInPageSave`'s `busy` being `pending || state !== "idle"` — the same
  // idle its toast effect fires on — so a rail that redefines `busy` moves
  // the toast's timing too (the AC3 jsdom pin with a slow parent catches it).
  const sentTo = sentToOf(saveData);
  const navigate = useNavigate();
  useEffect(() => {
    if (sentTo === null || busy) return;
    void navigate(sentTo, { replace: true, ...landingOptions() });
  }, [sentTo, busy, navigate]);
  const noteId = useId();
  const unregisteredNoteId = useId();
  if (loaderData.forbidden !== null) {
    return (
      <OrgForbidden
        reason={loaderData.forbidden}
        surface="auth"
        organizationId={loaderData.organizationId}
      />
    );
  }
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner or show-once card left by an earlier
  // no-JS post. Both legs keep reporting into the same surfaces below, and
  // the module's cards are handed the same `source`, so a show-once value
  // their intent answered reaches them by either leg too.
  const source = saveData ?? actionData;
  // A refusal that names a field belongs under that field (and in the
  // modal's summary), never in either banner (D-216 (g), D-227).
  const refusal =
    source !== undefined && "error" in source && typeof source.error === "string"
      ? {
          error: source.error,
          field:
            "field" in source && typeof source.field === "string"
              ? (source.field as SsoField)
              : undefined,
        }
      : null;
  const fieldError =
    refusal !== null && refusal.field !== undefined
      ? { error: refusal.error, field: refusal.field }
      : null;
  const error = refusal !== null && refusal.field === undefined ? refusal.error : null;
  const registered = source !== undefined && isRegistered(source) ? source : null;
  const sendFailedRetry = sendFailed === "own" ? { send: retry, busy } : undefined;
  return (
    <OrgPageFrame tab={t("auth.title")}>
      {error !== null ? (
        <Banner variant="error" data-testid="org-sso-error">
          {error}
        </Banner>
      ) : null}
      {sendFailed !== null ? (
        <SendFailedBanner retry={sendFailedRetry} data-testid="org-auth-send-failed" />
      ) : null}
      {registered !== null ? (
        // Show-once IdP-side setup values: an on-page card (the webhook-secret
        // shape) is the completion surface — no success Banner, no toast.
        <Card padding="md" data-testid="org-sso-registered">
          {registered.registeredType === "saml" ? (
            <span className="flex flex-col gap-1 text-fg text-sub">
              <span>{t("sso.samlRegisteredNote", { domain: registered.registeredDomain })}</span>
              <span>
                {t("sso.spMetadataLabel")}{" "}
                <code className="break-all text-sub">{registered.spMetadataUrl}</code>
              </span>
              <span>
                {t("sso.acsLabel")}{" "}
                <code className="break-all text-sub">{registered.acsOrCallbackUrl}</code>
              </span>
            </span>
          ) : (
            <span className="flex flex-col gap-1 text-fg text-sub">
              <span>{t("sso.registeredNote", { domain: registered.registeredDomain })}</span>
              <code className="break-all text-sub">{registered.acsOrCallbackUrl}</code>
            </span>
          )}
        </Card>
      ) : null}

      {/* The mock's one story of how staff get in: the 2FA requirement,
       * single sign-on, then the module's two cards — its policies and its
       * joiner-and-leaver synchronisation. */}
      <Card padding="md">
        <CardTitle>{t("auth.twoFactorHeading")}</CardTitle>
        <PolicySwitchRow
          label={t("auth.twoFactorRequire")}
          checked={loaderData.twoFactor.required}
          busy={pressed === "policy"}
          disabled={busy}
          onToggle={submitTwoFactorPolicy}
          testId="org-2fa-policy"
          describedBy={
            loaderData.twoFactor.viewerUnregistered ? `${noteId} ${unregisteredNoteId}` : noteId
          }
        />
        {/* Under the switch only what the structure cannot say (D-258): the
         * consequence for the person pressing it, and — for a viewer the
         * requirement would hold — that their own next step is the onboarding
         * page. No explanation of 2FA, no reassurance (D-171). */}
        <p id={noteId} className="mt-2 text-fg-muted text-sub" data-testid="org-2fa-policy-note">
          {t("auth.twoFactorRequireNote")}
        </p>
        {loaderData.twoFactor.viewerUnregistered ? (
          <p
            id={unregisteredNoteId}
            className="mt-2 text-fg-muted text-sub"
            data-testid="org-2fa-policy-unregistered-note"
          >
            {t("auth.twoFactorUnregisteredNote")}
          </p>
        ) : null}
      </Card>

      {/* A frame (D-410): a deleted row's focus lands on this card. */}
      <Card
        padding="md"
        role="group"
        aria-labelledby={ssoHeadingId}
        className="outline-none"
        {...LIST_FRAME_PROPS}
      >
        <CardTitle id={ssoHeadingId}>{t("sso.heading")}</CardTitle>
        {loaderData.providers.length === 0 ? (
          <EmptyState
            frame={false}
            title={t("sso.empty")}
            className="mt-3"
            // empty-action-none: The button below the card already offers Add.
            action={null}
            data-testid="org-sso-empty"
          />
        ) : (
          <ul className="m-0 mt-3 flex list-none flex-col p-0">
            {loaderData.providers.map((provider) => (
              <li key={provider.id} className={ENTRY_CLASSES} data-testid="org-sso-provider">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{providerTypeLabel(t, provider.type)}</span>
                    <Chip tier={1}>{t("sso.statusActive")}</Chip>
                  </div>
                  <DeleteProviderControl
                    provider={provider}
                    submitSave={submitHand(`delete:${provider.id}`)}
                    busy={busy}
                    sending={pressed === `delete:${provider.id}`}
                  />
                </div>
                {provider.type === "saml" ? (
                  <dl className="m-0 mt-3 flex flex-col gap-1 text-sub">
                    <div className="flex flex-wrap gap-2">
                      <dt className="m-0 text-fg-muted">{t("sso.domainLabel")}</dt>
                      <dd className="m-0 break-all">{provider.domain}</dd>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <dt className="m-0 text-fg-muted">{t("sso.issuerLabel")}</dt>
                      <dd className="m-0 break-all">{provider.issuer}</dd>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <dt className="m-0 text-fg-muted">{t("sso.spMetadataLabel")}</dt>
                      <dd className="m-0 break-all">
                        <code>{provider.spMetadataUrl}</code>
                      </dd>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <dt className="m-0 text-fg-muted">{t("sso.acsLabel")}</dt>
                      <dd className="m-0 break-all">
                        <code>{provider.acsOrCallbackUrl}</code>
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <dl className="m-0 mt-3 flex flex-col gap-1 text-sub">
                    <div className="flex flex-wrap gap-2">
                      <dt className="m-0 text-fg-muted">{t("sso.domainLabel")}</dt>
                      <dd className="m-0 break-all">{provider.domain}</dd>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <dt className="m-0 text-fg-muted">{t("sso.clientIdLabel")}</dt>
                      <dd className="m-0 break-all">{provider.clientId}</dd>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <dt className="m-0 text-fg-muted">{t("sso.callbackLabel")}</dt>
                      <dd className="m-0 break-all">
                        <code>{provider.acsOrCallbackUrl}</code>
                      </dd>
                    </div>
                  </dl>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3">
          <Button type="button" onClick={() => setAddOpen(true)} data-testid="org-sso-add-open">
            {t("sso.addOpen")}
          </Button>
        </div>
      </Card>

      {/* A loaded module's own cards, on the same rail: disabled with the
       * rest while a save is in flight, refused in the band above, read back
       * by the revalidation, and handed the rail's latest answer by either
       * leg. The module toasts its own completions. */}
      <FragmentPoint
        point={orgAuthPoliciesPoint}
        data={webFragmentData(orgAuthPoliciesPoint, loaderData)}
        busy={busy}
        submit={sendHand("module")}
        saved={source}
      />
      <FragmentPoint
        point={orgAuthProvisioningPoint}
        data={webFragmentData(orgAuthProvisioningPoint, loaderData)}
        busy={busy}
        submit={sendHand("module")}
        saved={source}
      />

      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) setProviderType("google");
        }}
      >
        {addOpen && (
          <DialogContent data-testid="org-sso-add-modal">
            <DialogHeader>
              <DialogTitle>{t("sso.addModalTitle")}</DialogTitle>
            </DialogHeader>
            {error !== null ? (
              <Banner variant="error" className="mb-3" data-testid="org-sso-add-error">
                {error}
              </Banner>
            ) : null}
            {sendFailed !== null ? (
              <SendFailedBanner className="mb-3" retry={sendFailedRetry} />
            ) : null}
            <AddProviderForm
              providerType={providerType}
              onProviderTypeChange={setProviderType}
              submitSave={submitHand("register")}
              busy={busy}
              sending={pressed === "register"}
              answer={source}
              refusal={fieldError}
            />
          </DialogContent>
        )}
      </Dialog>
    </OrgPageFrame>
  );
}

/**
 * The registration form inside the add modal, with its own empty check
 * before the send (D-216 (g), D-227): the browser's bubble never speaks
 * (`noValidate`, no native `required` — `Field` supplies the required badge),
 * every DRAWN field that is empty gets the one catalog sentence under it,
 * and the summary lists each field name followed by its message in form
 * order and takes focus (D-215 (a)). Only a form with no empty field reaches
 * the rail. The action's own `field`-bound refusal arrives through `answer`
 * and lands on the same field and in the same summary. The modal remounts
 * this form on every open, which clears the client's last sentences.
 */
function AddProviderForm({
  providerType,
  onProviderTypeChange,
  submitSave,
  busy,
  sending,
  answer,
  refusal,
}: {
  providerType: "google" | "entra" | "saml";
  onProviderTypeChange: (type: "google" | "entra" | "saml") => void;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
  /** The rail's in-flight face (§8): the fields and the button hold while any send runs. */
  busy: boolean;
  /** Whether the in-flight send is this form's register: the button spins. */
  sending: boolean;
  /** The rail's latest answer by either leg: its identity marks an arrival. */
  answer: unknown;
  /** The action's `field`-bound refusal carried by `answer`, or null. */
  refusal: { error: string; field: SsoField } | null;
}) {
  const { t } = useTranslation("org");
  const labels: Record<SsoField, string> = {
    domain: t("sso.domainLabel"),
    entraTenantId: t("sso.entraTenantLabel"),
    metadataXml: t("sso.metadataLabel"),
    clientId: t("sso.clientIdLabel"),
    clientSecret: t("sso.clientSecretLabel"),
  };
  const refused = (field: SsoField): string | null =>
    refusal !== null && refusal.field === field ? refusal.error : null;
  const [domainError, setDomainError] = useFieldRefusal(refused("domain"), answer);
  const [tenantError, setTenantError] = useFieldRefusal(refused("entraTenantId"), answer);
  const [metadataError, setMetadataError] = useFieldRefusal(refused("metadataXml"), answer);
  const [clientIdError, setClientIdError] = useFieldRefusal(refused("clientId"), answer);
  const [secretError, setSecretError] = useFieldRefusal(refused("clientSecret"), answer);
  const domainRef = useRef<HTMLInputElement>(null);
  const tenantRef = useRef<HTMLInputElement>(null);
  const metadataRef = useRef<HTMLTextAreaElement>(null);
  const clientIdRef = useRef<HTMLInputElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const controls: Record<
    SsoField,
    {
      ref: { current: HTMLInputElement | HTMLTextAreaElement | null };
      setError: (error: string | null) => void;
    }
  > = {
    domain: { ref: domainRef, setError: setDomainError },
    entraTenantId: { ref: tenantRef, setError: setTenantError },
    metadataXml: { ref: metadataRef, setError: setMetadataError },
    clientId: { ref: clientIdRef, setError: setClientIdError },
    clientSecret: { ref: secretRef, setError: setSecretError },
  };
  // The summary's items (D-215 (a)), one array per failure: the action's
  // field-bound refusal, built once per answer (its identity is the arrival
  // that takes focus), or the client's own list written on an empty submit.
  const itemsOf = (bound: typeof refusal): ReadonlyArray<FormErrorSummaryItem> =>
    bound === null
      ? []
      : [
          {
            label: labels[bound.field],
            message: bound.error,
            targetTestId: SSO_FIELD_TEST_IDS[bound.field],
          },
        ];
  const [summary, setSummary] = useState<{
    answer: unknown;
    items: ReadonlyArray<FormErrorSummaryItem>;
  }>(() => ({ answer, items: itemsOf(refusal) }));
  if (summary.answer !== answer) {
    setSummary({ answer, items: itemsOf(refusal) });
  }
  // A change of type redraws the field set: the client's last sentences and
  // the summary's rows belong to fields that may no longer exist, so they go
  // (the material request hand's stance on a change of kind).
  const changeType = (type: "google" | "entra" | "saml") => {
    onProviderTypeChange(type);
    for (const { setError } of Object.values(controls)) setError(null);
    setSummary({ answer, items: [] });
  };
  const refuseEmpty = (event: FormEvent<HTMLFormElement>) => {
    const items: FormErrorSummaryItem[] = [];
    const message = t("sso.errors.required");
    for (const field of SSO_FIELDS_BY_TYPE[providerType]) {
      const { ref, setError } = controls[field];
      if ((ref.current?.value ?? "").trim() !== "") continue;
      setError(message);
      items.push({ label: labels[field], message, targetTestId: SSO_FIELD_TEST_IDS[field] });
    }
    if (items.length > 0) {
      event.preventDefault();
      setSummary({ answer, items });
      return;
    }
    submitSave(event);
  };
  return (
    <Form method="post" className="flex flex-col gap-3" noValidate onSubmit={refuseEmpty}>
      <input type="hidden" name="intent" value="register" />
      <FormErrorSummary items={summary.items} testId="org-sso-add-error-summary" />
      <Field label={t("sso.typeLabel")} required>
        <Select
          name="type"
          value={providerType}
          onChange={(event) =>
            changeType(
              event.currentTarget.value === "entra"
                ? "entra"
                : event.currentTarget.value === "saml"
                  ? "saml"
                  : "google",
            )
          }
          disabled={busy}
          data-testid="org-sso-type"
        >
          <option value="google">{t("sso.typeGoogle")}</option>
          <option value="entra">{t("sso.typeEntra")}</option>
          <option value="saml">{t("sso.typeSaml")}</option>
        </Select>
      </Field>
      <Field
        label={labels.domain}
        hint={t("sso.domainHint")}
        required
        error={domainError}
        errorTestId="org-sso-domain-error"
      >
        <Input
          ref={domainRef}
          type="text"
          name="domain"
          placeholder="example.co.jp"
          data-testid={SSO_FIELD_TEST_IDS.domain}
          disabled={busy}
          onChange={() => setDomainError(null)}
        />
      </Field>
      {providerType === "entra" ? (
        <Field
          label={labels.entraTenantId}
          hint={t("sso.entraTenantHint")}
          required
          error={tenantError}
          errorTestId="org-sso-entra-tenant-error"
        >
          <Input
            ref={tenantRef}
            type="text"
            name="entraTenantId"
            data-testid={SSO_FIELD_TEST_IDS.entraTenantId}
            disabled={busy}
            onChange={() => setTenantError(null)}
          />
        </Field>
      ) : null}
      {providerType === "saml" ? (
        <Field
          label={labels.metadataXml}
          hint={t("sso.metadataHint")}
          required
          error={metadataError}
          errorTestId="org-sso-metadata-error"
        >
          <Textarea
            ref={metadataRef}
            name="metadataXml"
            rows={8}
            spellCheck={false}
            data-testid={SSO_FIELD_TEST_IDS.metadataXml}
            disabled={busy}
            onChange={() => setMetadataError(null)}
          />
        </Field>
      ) : (
        <>
          <Field
            label={labels.clientId}
            required
            error={clientIdError}
            errorTestId="org-sso-client-id-error"
          >
            <Input
              ref={clientIdRef}
              type="text"
              name="clientId"
              data-testid={SSO_FIELD_TEST_IDS.clientId}
              disabled={busy}
              onChange={() => setClientIdError(null)}
            />
          </Field>
          <Field
            label={labels.clientSecret}
            hint={t("sso.clientSecretHint")}
            required
            error={secretError}
            errorTestId="org-sso-client-secret-error"
          >
            <Input
              ref={secretRef}
              type="password"
              name="clientSecret"
              autoComplete="off"
              data-testid={SSO_FIELD_TEST_IDS.clientSecret}
              disabled={busy}
              onChange={() => setSecretError(null)}
            />
          </Field>
        </>
      )}
      <p className="m-0 text-fg-muted text-sub">
        {providerType === "saml" ? t("sso.addModalNoteSaml") : t("sso.addModalNote")}
      </p>
      <DialogFooter className="mt-0">
        <Button
          type="submit"
          variant="solid"
          disabled={busy}
          busy={sending}
          data-testid="org-sso-register"
        >
          {t("sso.submit")}
        </Button>
      </DialogFooter>
    </Form>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here. The policy
// answer that names a destination (`sentTo`) re-runs no loader either: the
// page is leaving on its own marked move, and the loader's gate would
// otherwise bounce it first as an unmarked navigation (D-258).
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  if (sentToOf(args.actionResult as SaveData | TransportFailed | undefined) !== null) return false;
  return shouldRevalidateIgnoringSettings(args);
};

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
