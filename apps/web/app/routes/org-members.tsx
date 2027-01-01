import { STAFF_INVITATION_BULK_MAX } from "@matchwire/db";
import {
  findRouteIntent,
  type OrgMembersRowMenuData,
  orgMembersIntentSlot,
  orgMembersRowMenuPoint,
} from "@matchwire/edition";
import { ORG_MEMBER_ROLES, type OrgMemberRole } from "@matchwire/schema";
import {
  type CSSProperties,
  type FormEvent,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  Form,
  UNSAFE_DataRouterContext,
  useLocation,
  useNavigate,
  useNavigation,
  useSearchParams,
} from "react-router";
import { FragmentPoint, webFragmentData } from "../components/fragment-point";
import { InPageLens } from "../components/in-page-lens";
import { orgActionErrorLabel } from "../components/org-action-labels";
import { OrgForbidden, orgRoleLabels } from "../components/org-labels";
import { OrgPageFrame } from "../components/org-page-frame";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { Confirm } from "../components/ui/confirm";
import { ConfirmPopover } from "../components/ui/confirm-popover";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { landingOptions } from "../components/landing-focus";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemSlot,
  DropdownMenuTrigger,
  useMenuConfirmFocus,
} from "../components/ui/dropdown-menu";
import { EmptyState } from "../components/ui/empty-state";
import { Field } from "../components/ui/field";
import { Input, Textarea } from "../components/ui/input";
import { watchTheReturn } from "../components/ui/overlay-close-focus";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { PersonChipAvatar } from "../components/ui/person-chip";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover";
import { Select } from "../components/ui/select";
import { StateChip } from "../components/ui/state-chip";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "../components/ui/table";
import { LinkTab, LinkTabs } from "../components/ui/tabs";
import { toast } from "../components/ui/toast";
import { loadWebFragment } from "../edition-web-fragment.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { inPageMoveLinkProps, inPageMoveOptions, useInPageTabMove } from "../lib/in-page-move";
import { formatDate } from "../lib/intl-format";
import { pageCountOf, readClampedPage } from "../lib/page-param";
import { type InviteCsvErrorReason, parseInviteCsv } from "../lib/invite-csv";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import {
  membersParamsWithPage,
  membersParamsWithTab,
  ORG_INVITE_BULK_MAX,
  ORG_MEMBERS_PAGE_SIZE,
  parseMembersSearch,
} from "../org-members-params";
import {
  changeMemberRole,
  inviteStaffBulk,
  loadOrgMembersPage,
  loadStaffInvitationsPage,
  type PendingInviteCollision,
  removeMember,
  replaceStaffInvitationMail,
  requireOrgAdmin,
  resendStaffInvitationMail,
  revokeInvitation,
} from "../org.server";
import type { Route } from "./+types/org-members";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { guardTransport, isTransportFailed, type TransportFailed } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The members page: ONE table experience — a members tab
 * (search + role filter + numbered paging + per-row role select that stages
 * its change behind an inline confirm, D-199 + a kebab whose remove verb
 * confirms in-menu) and an invites tab (PENDING invitations only; accepted
 * ones appear as members; the row menu's revoke confirms in-menu too). STAFF INVITATIONS
 * stay the entrance: an invitation grants nothing by itself — membership
 * and the staff account appear when the invitee accepts
 * (/org/invite?token=, D-232). The invite URL is never drawn on this page: sending
 * completes with one toast, and the pending row's menu copies the SAME URL
 * for as long as the invitation is valid (ADR-0245, D-169). A loaded module
 * may put one item of its own in a member row's menu, at the point
 * `org-members.row-menu`, with the intents it registers in
 * `orgMembersIntentSlot`; community draws and answers nothing there.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const { t } = getInstance(context);
  const metaTitle = t("org:members.metaTitle");
  const gate = await requireOrgAdmin(request);
  if (!gate.ok) {
    return data(
      {
        // The refusal names itself in the tab, as every staff 403 does.
        metaTitle: t("common:forbidden.metaTitle"),
        forbidden: gate.reason,
        organizationId: gate.organizationId,
        tab: "members" as const,
        q: "",
        role: undefined,
        page: 1,
        members: null,
        invites: null,
      } as const,
      { status: 403 },
    );
  }
  const parsed = parseMembersSearch(new URL(request.url).searchParams);
  if (parsed === null) {
    throw data(t("common:error.invalidSubmission"), { status: 400 });
  }
  // `q`/`role`/`page` belong to the SELECTED tab's list; the other tab's
  // read feeds only its label count, so it takes no narrowing at all.
  const narrowing = { q: parsed.q === "" ? undefined : parsed.q, role: parsed.role };
  const unnarrowed = { offset: 0, limit: ORG_MEMBERS_PAGE_SIZE };
  const selected = <T extends { total: number }>(
    read: (input: typeof narrowing & typeof unnarrowed) => Promise<T>,
  ) =>
    readClampedPage(parsed.page, ORG_MEMBERS_PAGE_SIZE, (offset) =>
      read({ ...narrowing, offset, limit: ORG_MEMBERS_PAGE_SIZE }),
    );
  const [members, invites] = await Promise.all([
    parsed.tab === "members"
      ? selected((input) => loadOrgMembersPage(gate.context, input))
      : loadOrgMembersPage(gate.context, unnarrowed).then((result) => ({ result, page: 1 })),
    parsed.tab === "invites"
      ? selected((input) => loadStaffInvitationsPage(gate.context, input))
      : loadStaffInvitationsPage(gate.context, unnarrowed).then((result) => ({
          result,
          page: 1,
        })),
  ]);
  return {
    metaTitle,
    forbidden: null,
    organizationId: gate.context.organizationId,
    tab: parsed.tab,
    q: parsed.q,
    role: parsed.role,
    page: parsed.tab === "members" ? members.page : invites.page,
    members: members.result,
    invites: invites.result,
    // What a module's item in the member rows' menus renders from — nothing
    // in a build without one. Asked for the rows on the page shown, so not at
    // all while the invites table is the one shown.
    ...(parsed.tab === "members"
      ? await loadWebFragment(orgMembersRowMenuPoint, {
          organizationId: gate.context.organizationId,
          personIds: members.result.rows.map((member) => member.personId),
        })
      : {}),
  } as const;
}

/** The intents this action answers itself; a module's bundle cannot take one of these names. */
const CORE_INTENTS = [
  "bulkInvite",
  "resendInvite",
  "replaceInvite",
  "revokeInvite",
  "changeRole",
  "remove",
];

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
  const added = findRouteIntent(orgMembersIntentSlot, intent, CORE_INTENTS);
  if (added !== undefined) {
    const result = await added.handle({
      request,
      formData: form,
      organizationId: gate.context.organizationId,
      t,
    });
    if ("error" in result) return data({ error: result.error }, { status: 400 });
    // The completion's sentence is the module's; the page says it in its toast.
    return { ok: true as const, intent: result.intent, note: result.note };
  }
  if (intent === "bulkInvite") {
    // Two legs into ONE entry list: the CSV path posts `entries` (JSON,
    // JS-parsed client side), the textarea path posts `emails` + one
    // `role` applied to every line (also the no-JS plain form leg).
    const entriesRaw = form.get("entries");
    let entries: { email: string; role: string }[];
    if (typeof entriesRaw === "string" && entriesRaw !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(entriesRaw);
      } catch {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      if (
        !Array.isArray(parsed) ||
        !parsed.every(
          (entry): entry is { email: string; role: string } =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { email?: unknown }).email === "string" &&
            typeof (entry as { role?: unknown }).role === "string",
        )
      ) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      entries = parsed;
    } else {
      const role = String(form.get("role") ?? "");
      entries = String(form.get("emails") ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((email) => ({ email, role }));
    }
    if (entries.length === 0) {
      return data({ error: t("org:members.bulkEmptyError") }, { status: 400 });
    }
    if (entries.length > STAFF_INVITATION_BULK_MAX) {
      return data(
        { error: t("org:members.bulkTooManyError", { max: STAFF_INVITATION_BULK_MAX }) },
        { status: 400 },
      );
    }
    const result = await inviteStaffBulk(gate.context, {
      entries,
      invitedByPersonId: gate.session.personId,
      origin: new URL(request.url).origin,
      compositionLocale: getLocale(context),
    });
    // Counts, never URLs (ADR-0245): the client picks the completion
    // sentence from created vs mailed, and the URL is copied from the row.
    return {
      ok: true as const,
      bulk: {
        created: result.created.length,
        mailed: result.created.filter((delivery) => delivery.mailed).length,
        failures: result.failures.map((failure) => ({
          email: failure.email,
          message: orgActionErrorLabel(t, failure.reason),
          // The standing row a pending refusal collided with (ids and
          // roles only — still no URL): the band points the admin at it.
          ...(failure.pending !== undefined ? { pending: failure.pending } : {}),
        })),
      },
      // Suppressed recipient (ADR-0124): the invites stand (the row's copy
      // is the delivery), but the admin sees WHY no mail went out — the
      // same catalog message as the candidate sign-in surface.
      ...(result.created.some((delivery) => delivery.mailSuppressed)
        ? { error: t("auth:errors.emailSuppressed") }
        : {}),
    };
  }
  if (intent === "resendInvite") {
    const result = await resendStaffInvitationMail(gate.context, {
      invitationId: String(form.get("invitationId") ?? ""),
      origin: new URL(request.url).origin,
      compositionLocale: getLocale(context),
    });
    if ("error" in result) {
      return data({ error: orgActionErrorLabel(t, result.error) }, { status: 400 });
    }
    return {
      ok: true as const,
      intent: "resendInvite" as const,
      ...(result.delivery.mailSuppressed ? { error: t("auth:errors.emailSuppressed") } : {}),
    };
  }
  if (intent === "replaceInvite") {
    // The band's role change (D-219): the old pending row goes, a new one
    // for the same address and the asked role is issued and mailed. The
    // resend shape — counts and reasons, never the URL.
    const result = await replaceStaffInvitationMail(gate.context, {
      invitationId: String(form.get("invitationId") ?? ""),
      role: String(form.get("role") ?? ""),
      invitedByPersonId: gate.session.personId,
      origin: new URL(request.url).origin,
      compositionLocale: getLocale(context),
    });
    if ("error" in result) {
      return data({ error: orgActionErrorLabel(t, result.error) }, { status: 400 });
    }
    return {
      ok: true as const,
      intent: "replaceInvite" as const,
      ...(result.delivery.mailSuppressed ? { error: t("auth:errors.emailSuppressed") } : {}),
    };
  }
  if (intent === "revokeInvite") {
    const result = await revokeInvitation(gate.context, {
      invitationId: String(form.get("invitationId") ?? ""),
    });
    if ("error" in result) {
      return data({ error: orgActionErrorLabel(t, result.error) }, { status: 400 });
    }
    return { ok: true as const, intent: "revokeInvite" as const };
  }
  if (intent === "changeRole") {
    const result = await changeMemberRole(gate.context, {
      personId: String(form.get("personId") ?? ""),
      role: String(form.get("role") ?? ""),
    });
    if ("error" in result) {
      return data({ error: orgActionErrorLabel(t, result.error) }, { status: 400 });
    }
    // Echo the verb: the ok body is otherwise bare, and the client's
    // verb-specific completion toast needs to tell the verbs apart.
    return { ok: true as const, intent: "changeRole" as const };
  }
  if (intent === "remove") {
    const result = await removeMember(gate.context, {
      personId: String(form.get("personId") ?? ""),
    });
    if ("error" in result) {
      return data({ error: orgActionErrorLabel(t, result.error) }, { status: 400 });
    }
    return { ok: true as const, intent: "remove" as const };
  }
  return data({ error: t("org:errors.unknownAction") }, { status: 400 });
}

/** The action's response shapes — the page's one fetcher rail is typed on it. */
type SaveData =
  | { error: string }
  | {
      ok: true;
      /**
       * How many were created and how many of those got their mail; refused
       * entries by address, a pending collision naming the standing row and
       * the role the entry asked for.
       */
      bulk: {
        created: number;
        mailed: number;
        failures: { email: string; message: string; pending?: PendingInviteCollision }[];
      };
      /** Suppressed recipient (ADR-0124): the invites stand, WITH an error. */
      error?: string;
    }
  | {
      ok: true;
      intent: "resendInvite" | "replaceInvite";
      /** Suppressed recipient (ADR-0124): the invite stands, WITH an error. */
      error?: string;
    }
  | { ok: true; intent: "changeRole" | "remove" | "revokeInvite" }
  /** A module's intent completed: `note` is its completion sentence, said in the page's toast. */
  | { ok: true; intent: string; note: string };

/** The copy wire's response — `{ inviteUrl }` on 200, `{ error }` otherwise. */
type InviteUrlResponse = { inviteUrl?: string; error?: string };

/** A refusal the copy wire spelled out — carried past the clipboard's own rejection. */
class InviteUrlRefused extends Error {
  override name = "InviteUrlRefused";
}

/**
 * Where it is narrow both tables stop being columns: the ONE table keeps its
 * DOM (testids, forms, the role select's and ⋯'s names) and each row becomes
 * a two-line stack — who it is with the row menu at the right end, then the
 * role (a select for a member, "role · invited on date" for an invitation,
 * whose expiry continues it on the line below, D-257). The members table
 * turns below `sm`; the invitations table by its own box (below).
 * No horizontal scroll box and no dropped column: at 390 wide the card leaves
 * 285px, and three columns squeeze the role select down to its arrow. Same
 * reading as the candidate's /privacy rows (D-113, D-188).
 */
const NARROW_HIDDEN_CLASSES = "max-sm:hidden";
const NARROW_CELL_CLASSES = "max-sm:p-0";
/**
 * The members table is a CSS grid at EVERY width (D-190's reading of D-188,
 * D-199): `thead`/`tbody` render as `contents`, and at `sm` and up the head
 * row and every row lay on the table's own tracks (subgrid). The row whose
 * role change is armed widens its role cell to the whole row, so the confirm
 * band comes out on the row's next line while the name cell keeps the width
 * it had before the press. Below `sm` the row is the two-line stack above.
 * The column templates ride CSS variables on the table (the shared-companies
 * rows' shape): the design gate keeps arbitrary utility values out.
 */
const MEMBER_TABLE_CLASSES = "grid grid-cols-(--member-cols)";
const MEMBER_TABLE_COLS = "minmax(0,1fr) max-content max-content";
const MEMBER_ROW_COLS = "minmax(0,1fr) auto";
const MEMBER_HEAD_CLASSES = "contents";
/** `thead` renders as `contents`, so its own rule is gone: the head row carries the darker rule itself (and none below `sm`). */
const MEMBER_HEAD_ROW_CLASSES =
  "col-span-full border-border max-sm:block max-sm:border-b-0 sm:grid sm:grid-cols-subgrid";
const MEMBER_BODY_CLASSES = "contents";
/** At `sm` and up the cells stretch to the row's height (the table's own posture, `align-top` content), so every cell of a row starts on one line. */
const MEMBER_ROW_CLASSES =
  "col-span-full grid max-sm:grid-cols-(--member-row-cols) max-sm:items-start max-sm:gap-x-2 max-sm:gap-y-2 max-sm:py-3 sm:grid-cols-subgrid";
const MEMBER_NAME_CELL_CLASSES = "col-start-1 row-start-1 min-w-0";
/** The resting role: the second column; the stack's second line below `sm`. */
const MEMBER_ROLE_CELL_IDLE_CLASSES =
  "max-sm:col-span-full max-sm:row-start-2 sm:col-start-2 sm:row-start-1";
/** The open confirm band: the row's next line at the row's full width, at both widths. */
const MEMBER_ROLE_CELL_ARMED_CLASSES = "col-span-full row-start-2";
const MEMBER_ACTION_CELL_CLASSES = "row-start-1 text-right max-sm:col-start-2 sm:col-start-3";
/**
 * The invitations table answers to the box it stands in, never to the
 * viewport: the settings rail and the page's own gutters leave it 535px at a
 * 640px viewport and 552px at 901px, and five columns do not fit there. Under
 * 42rem of box it is the stack; from 42rem it is columns. The table cannot
 * ask its own width, so the box is a wrapper of the table's width.
 */
const INVITE_BOX_CLASSES = "@container";
const INVITE_TABLE_CLASSES = "@max-2xl:block";
const INVITE_HEAD_CLASSES = "@max-2xl:hidden";
const INVITE_BODY_CLASSES = "@max-2xl:block";
const INVITE_CELL_CLASSES = "@max-2xl:p-0";
/**
 * In columns only the address gives way: a head, a role, a date and the
 * expired chip stay on one line, because the address is as long as the
 * person typed it and no box width can promise the rest their room.
 */
const INVITE_ONE_LINE_CLASSES = "@2xl:whitespace-nowrap";
/**
 * The invitation's stack: no row gap — the first line's two cells carry the
 * 8px to the fact line themselves, so the expiry (the fact line's third
 * fact, too long for one line at 390) continues it on the next line with no
 * gap, aligned with the left edge of the invitation date (D-257).
 */
const NARROW_INVITE_ROW_CLASSES =
  "@max-2xl:grid @max-2xl:grid-cols-(--invite-row-cols) @max-2xl:items-start @max-2xl:py-3";
const NARROW_INVITE_ROW_COLS = "auto minmax(0,1fr) auto";
/** The first line's cells: the 8px between the stack's first line and its fact line. */
const NARROW_INVITE_FIRST_LINE_CLASSES = "@max-2xl:pb-2";
/** The stacked row's second line for an invitation: the fact line in the meta step. */
const NARROW_INVITE_META_CLASSES = "@max-2xl:text-fg-muted @max-2xl:text-meta";
/** A date on the fact line: one box that stays whole while the cell can hold it. */
const NARROW_INVITE_DATE_CLASSES = "@max-2xl:inline-block @max-2xl:max-w-full";
/** The stack's own words before a date, drawn only where the column heads are not. */
const NARROW_INVITE_LABEL_CLASSES = "whitespace-pre-wrap @2xl:hidden";

/**
 * The rail's `submitPayload` keyed by the hand that sends (D-253): the page
 * remembers the key of an ACCEPTED send so the one hand whose send it is
 * wears `busy`; an ignored dispatch changes nothing.
 */
type SendHand = (hand: string) => (formData: FormData) => boolean;

/** The ⋯ a closed menu returns focus to (Radix, after this) leaves with its row: watch it. */
function watchTheMenuDoor(): void {
  const pathname = window.location.pathname;
  queueMicrotask(() => watchTheReturn(pathname));
}

/**
 * The row kebab: remove is the page's ONLY verb in it, and it confirms
 * IN-MENU (the mock's two-step — note, confirm, back) so no exposed danger
 * button ever sits on a row. A loaded module's item, when it draws one for
 * this person, stands before remove and confirms in the same menu: the menu
 * shows ONE face at a time — its items, the remove confirm, or the module's
 * confirm (the fragment draws its own note, confirm and back there) — and
 * closing it returns it to its items. Radix portals the menu, so no overflow
 * context clips it.
 * The confirm and the back are menu items (`DropdownMenuItemSlot`, D-204):
 * Tab is swallowed by the menu, so the keyboard's road to them is the arrow
 * keys, and the menu opens with focus on Cancel, away from the danger verb
 * (§8 `Confirm`).
 */
function MemberRowMenu({
  personId,
  name,
  sendHand,
  disabled,
  sending,
  moduleData,
}: {
  personId: string;
  name: string;
  sendHand: SendHand;
  /** The rail's in-flight face (D-253): every hand holds while any send runs. */
  disabled: boolean;
  /** Whether the in-flight send is this row's — its remove, or its module item's: the ⋯ the closed menu returned to spins. */
  sending: boolean;
  /** What the loader got for the module's item, the same value on every row; `undefined` without one. */
  moduleData: OrgMembersRowMenuData | undefined;
}) {
  const { t } = useTranslation("org");
  const [open, setOpen] = useState(false);
  const [face, setFace] = useState<"items" | "remove" | "module">("items");
  const noteId = `org-member-remove-note-${personId}`;
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useMenuConfirmFocus(face === "remove", cancelRef);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setFace("items");
      }}
    >
      <DropdownMenuTrigger asChild disabled={disabled}>
        {/* The row menu's trigger is the glyph AND the word (D-234, §12):
            the accessible name includes both the visible action label and the member's name (WCAG 2.5.3).
            Selecting the confirm closes the menu, so the ⋯ is the hand left
            standing: it wears the in-flight face of the remove (D-254). */}
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          busy={sending}
          aria-label={t("members.rowActionsLabel", { name })}
          data-testid={`org-member-menu-${personId}`}
        >
          <span aria-hidden="true">⋯</span>
          {t("members.rowActions")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={watchTheMenuDoor}>
        {face === "remove" ? (
          <div className="px-1 py-1">
            <p id={noteId} className="m-0 mb-2 px-2 text-fg-muted text-sub">
              {t("members.removeWarning")}
            </p>
            <DropdownMenuItemSlot
              onSelect={() => {
                const formData = new FormData();
                formData.set("intent", "remove");
                formData.set("personId", personId);
                sendHand(`remove:${personId}`)(formData);
              }}
            >
              <Button
                type="button"
                variant="danger"
                size="sm"
                className="w-full"
                disabled={disabled}
                aria-describedby={noteId}
                data-testid={`org-member-remove-confirm-${personId}`}
              >
                {t("members.removeConfirm")}
              </Button>
            </DropdownMenuItemSlot>
            {/* Selecting closes the menu (Radix's default), which returns it to its items. */}
            <DropdownMenuItemSlot>
              <Button
                ref={cancelRef}
                type="button"
                size="sm"
                variant="ghost"
                className="mt-1 w-full"
                data-testid={`org-member-remove-cancel-${personId}`}
              >
                {t("members.removeCancel")}
              </Button>
            </DropdownMenuItemSlot>
          </div>
        ) : (
          <>
            {/* The module's item before the page's own, and its confirm in
                their place: the fragment is handed the rail under this row's
                own hand, so its send spins this row's ⋯ like the remove's. */}
            <FragmentPoint
              point={orgMembersRowMenuPoint}
              data={moduleData}
              personId={personId}
              name={name}
              busy={disabled}
              submit={sendHand(`module:${personId}`)}
              confirming={face === "module"}
              askConfirm={() => setFace("module")}
            />
            {/* Without data there is no fragment to draw a confirm: a read
                that dropped it while the menu was open leaves the page's item. */}
            {face === "items" || moduleData === undefined ? (
              <DropdownMenuItem
                className="text-error-text data-[highlighted]:text-error-text"
                data-testid={`org-member-remove-${personId}`}
                onSelect={(event) => {
                  // Keep the menu open: the danger verb confirms in place.
                  event.preventDefault();
                  setFace("remove");
                }}
              >
                {t("members.removeMenuItem")}
              </DropdownMenuItem>
            ) : null}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The invites-tab kebab (D-169): copy puts the row's SAME invitation URL on
 * the clipboard for as long as the invitation is valid (ADR-0245) — the item
 * exists only where it can work (`copyable`: a seal is stored and the row is
 * in date; a row from before the seal, or expired, offers resend alone);
 * resend re-issues a NEW token (the old URL dies, deliberately — a different
 * verb from copying); revoke deletes the row outright — its URL then falls
 * to the standing stable refusal, so it confirms IN-MENU in two steps (note
 * naming the address, danger confirm, back) like the member row's remove
 * (D-199; ADR-0138 classes it terminal — nothing undoes a dead URL).
 */
function InviteRowMenu({
  invitationId,
  email,
  copyable,
  sendHand,
  disabled,
  sending,
  copyUrl,
}: {
  invitationId: string;
  email: string;
  copyable: boolean;
  sendHand: SendHand;
  /** The rail's in-flight face (D-253): every hand holds while any send runs. */
  disabled: boolean;
  /** Whether the in-flight send is this row's resend or revoke: the ⋯ spins. */
  sending: boolean;
  copyUrl: (invitationId: string) => void;
}) {
  const { t } = useTranslation("org");
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const noteId = `org-invite-revoke-note-${invitationId}`;
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useMenuConfirmFocus(confirming, cancelRef);
  const dispatch = (intent: "resendInvite" | "revokeInvite") => {
    const formData = new FormData();
    formData.set("intent", intent);
    formData.set("invitationId", invitationId);
    sendHand(`${intent === "resendInvite" ? "resend" : "revoke"}:${invitationId}`)(formData);
  };
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setConfirming(false);
      }}
    >
      <DropdownMenuTrigger asChild disabled={disabled}>
        {/* Resend and the revoke's confirm both close the menu, so the ⋯ is
            the hand left standing and wears either send's in-flight face (D-254). */}
        <Button
          variant="ghost"
          size="sm"
          className="whitespace-nowrap"
          disabled={disabled}
          busy={sending}
          aria-label={t("members.inviteActionsLabel", { email })}
          data-testid={`org-invite-menu-${invitationId}`}
        >
          <span aria-hidden="true">⋯</span>
          {t("members.rowActions")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={watchTheMenuDoor}>
        {confirming ? (
          // The note names the address, so the face is capped and wraps: a
          // menu sized to one unbroken line would run past a phone's edge.
          <div className="max-w-xs px-1 py-1">
            <p
              id={noteId}
              className="m-0 mb-2 wrap-anywhere px-2 text-fg-muted text-sub"
              data-testid={noteId}
            >
              {t("members.revokeWarning", { email })}
            </p>
            <DropdownMenuItemSlot onSelect={() => dispatch("revokeInvite")}>
              <Button
                type="button"
                variant="danger"
                size="sm"
                className="w-full"
                disabled={disabled}
                aria-describedby={noteId}
                data-testid={`org-invite-revoke-confirm-${invitationId}`}
              >
                {t("members.revokeConfirm")}
              </Button>
            </DropdownMenuItemSlot>
            <DropdownMenuItemSlot>
              <Button
                ref={cancelRef}
                type="button"
                size="sm"
                variant="ghost"
                className="mt-1 w-full"
                data-testid={`org-invite-revoke-cancel-${invitationId}`}
              >
                {t("members.revokeCancel")}
              </Button>
            </DropdownMenuItemSlot>
          </div>
        ) : (
          <>
            {copyable ? (
              <DropdownMenuItem
                data-testid={`org-invite-copy-${invitationId}`}
                onSelect={() => copyUrl(invitationId)}
              >
                {t("members.copyUrlMenuItem")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              data-testid={`org-invite-resend-${invitationId}`}
              onSelect={() => dispatch("resendInvite")}
            >
              {t("members.resendMenuItem")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-error-text data-[highlighted]:text-error-text"
              data-testid={`org-invite-revoke-${invitationId}`}
              onSelect={(event) => {
                // Keep the menu open: the danger verb confirms in place.
                event.preventDefault();
                setConfirming(true);
              }}
            >
              {t("members.revokeMenuItem")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const CSV_REASON_KEYS: Record<InviteCsvErrorReason, string> = {
  invalid_email: "members.csvReasonEmail",
  invalid_role: "members.csvReasonRole",
  missing_role: "members.csvReasonMissingRole",
};

/**
 * What the person will and will not be able to reach once the role is saved
 * (ADR-0091): the confirm question's second sentence, keyed by the role the
 * select was moved TO.
 */
const ROLE_EFFECT_KEYS: Record<OrgMemberRole, string> = {
  admin: "members.roleEffect.admin",
  member: "members.roleEffect.member",
  evaluator: "members.roleEffect.evaluator",
};

/**
 * A role change the select has staged but the rail has not finished (D-199):
 * `armed` while the inline confirm asks; `false` once the submission was
 * accepted, so the select keeps showing the NEW role until the loader's
 * revalidation (or a refusal) lands — never a flicker back to the saved one.
 * One row at a time: moving another row's select replaces it.
 */
type RoleStage = { personId: string; role: OrgMemberRole; armed: boolean };

/**
 * The band row's role change (D-219): a pending invitation under another
 * role than the one just asked for is replaced — old row revoked, a new one
 * issued under the asked role — behind an anchored two-step (ConfirmPopover,
 * §8: the band's list must not grow a confirm band inline). The face names
 * the address and both roles and says the old URL dies; the confirm is the
 * solid verb (a replacement, not a destruction) and closes the face before
 * the rail takes the payload. Same-role duplicates get no button: resend
 * lives in the row's menu (D-169).
 */
function InviteReplaceConfirm({
  email,
  pending,
  roleLabels,
  sendHand,
  disabled,
  sending,
}: {
  email: string;
  pending: PendingInviteCollision;
  roleLabels: Record<OrgMemberRole, string>;
  sendHand: SendHand;
  /** The rail's in-flight face (D-253): every hand holds while any send runs. */
  disabled: boolean;
  /** Whether the in-flight send is this row's replace: the trigger the closed face returned to spins. */
  sending: boolean;
}) {
  const { t } = useTranslation("org");
  const [open, setOpen] = useState(false);
  const noteId = `org-invite-replace-note-${pending.invitationId}`;
  const triggerLabel = t("members.replaceTrigger", { role: roleLabels[pending.requestedRole] });
  return (
    <ConfirmPopover
      open={open}
      onOpenChange={setOpen}
      label={triggerLabel}
      trigger={
        <Button
          size="sm"
          disabled={disabled}
          busy={sending}
          data-testid={`org-invite-replace-${pending.invitationId}`}
        >
          {triggerLabel}
        </Button>
      }
    >
      <p id={noteId} className="m-0 text-fg-muted text-sub">
        {t("members.replaceWarning", {
          email,
          from: roleLabels[pending.role],
          to: roleLabels[pending.requestedRole],
        })}
      </p>
      <Button
        variant="solid"
        size="sm"
        className="self-start"
        disabled={disabled}
        aria-describedby={noteId}
        data-testid={`org-invite-replace-confirm-${pending.invitationId}`}
        onClick={() => {
          setOpen(false);
          const formData = new FormData();
          formData.set("intent", "replaceInvite");
          formData.set("invitationId", pending.invitationId);
          formData.set("role", pending.requestedRole);
          sendHand(`replace:${pending.invitationId}`)(formData);
        }}
      >
        {t("members.replaceConfirm")}
      </Button>
    </ConfirmPopover>
  );
}

/**
 * The tool row that stands on BOTH tabs (D-167), so a tab switch never moves
 * the tabs row or the table's top edge; on the invites tab it narrows the
 * pending invitations (email substring, invited role). The GET form is the
 * no-JS leg; with JS the select, Enter and the debounced search input all
 * make the move the form would, to the same address, but as an in-page move:
 * the list below shows the wait, and no scrim takes the focus from a person
 * who is still typing (D-478). The fields replace the params wholesale, so
 * the list returns to page 1 by construction; the hidden `tab` keeps the
 * invites tab selected on both legs (the members tab is the absent-`tab`
 * canonical form). The row is keyed by tab in the page, so a
 * switch (which drops `q`/`role` from the URL) stands it up empty instead of
 * showing the left tab's typed values.
 *
 * Both fields are controlled and say what the URL says, except while the
 * admin is typing (D-236): a draft holds the typed spelling and the chosen
 * role, and a landing whose `q`/`role` disagree with it while no debounce is
 * pending and no later move loads drops the draft — the bulk's invites-tab
 * landing drops `q` and `role` from the URL, and the fields follow. A landing
 * that agrees with the draft (its own search; the loader trims `q`) keeps the
 * typed spelling and the focus. A landing that arrives while a later
 * keystroke's debounce is pending, or is first drawn when that keystroke's
 * search is already loading, leaves the draft alone: that search is the next
 * landing. Every landing is judged, keyed on the location rather than on the
 * values — a page link pressed while a search is in flight lands with the
 * same `q` the draft never reached. The layout effect settles the draft
 * before the landing paints. The pending debounce is the page's, because the
 * tab links drop it too.
 */
function MembersToolRow({
  tab,
  q,
  role,
  roleLabels,
  debounceRef,
}: {
  tab: "members" | "invites";
  q: string;
  role: OrgMemberRole | undefined;
  roleLabels: Record<OrgMemberRole, string>;
  debounceRef: { current: ReturnType<typeof setTimeout> | undefined };
}) {
  const { t } = useTranslation("org");
  const navigate = useNavigate();
  const { state: moving, location: destination } = useNavigation();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const [draft, setDraft] = useState<{ q: string; role: string } | null>(null);
  const { key: landing, pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the location key IS the signal that a landing happened, even one that carried the same q/role
  useLayoutEffect(() => {
    if (debounceRef.current !== undefined || moving !== "idle") return;
    setDraft((current) =>
      current === null || (current.q.trim() === q && current.role === (role ?? ""))
        ? current
        : null,
    );
  }, [landing, moving, q, role, debounceRef]);
  const leaving = destination !== undefined && destination.pathname !== pathname;
  useLayoutEffect(() => {
    const cancel = () => {
      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
    };
    if (leaving) cancel();
    return cancel;
  }, [debounceRef, leaving]);
  const shown = draft ?? { q, role: role ?? "" };
  const search = (form: HTMLFormElement) => {
    clearTimeout(debounceRef.current);
    debounceRef.current = undefined;
    const fields = Array.from(new FormData(form), ([name, value]) => [name, String(value)]);
    navigate({ pathname, search: `?${new URLSearchParams(fields)}` }, inPageMoveOptions());
  };
  return (
    <Form
      method="get"
      className="mb-1.5 ml-auto flex max-w-full flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        search(event.currentTarget);
      }}
    >
      {tab === "invites" ? <input type="hidden" name="tab" value="invites" /> : null}
      <Select
        name="role"
        variant="compact"
        rowHeight="body"
        value={shown.role}
        aria-label={t("members.roleFilterLabel")}
        data-testid="org-members-role-filter"
        onChange={(event) => {
          setDraft({ q: shown.q, role: event.currentTarget.value });
          if (event.currentTarget.form !== null) search(event.currentTarget.form);
        }}
      >
        <option value="">{t("members.roleFilterAll")}</option>
        {ORG_MEMBER_ROLES.map((value) => (
          <option key={value} value={value}>
            {roleLabels[value]}
          </option>
        ))}
      </Select>
      <Input
        type="search"
        name="q"
        value={shown.q}
        placeholder={t("members.searchPlaceholder")}
        aria-label={tab === "invites" ? t("members.searchInvitesLabel") : t("members.searchLabel")}
        className="w-56 max-w-full py-1.5"
        data-testid="org-members-search"
        onChange={(event) => {
          const form = event.currentTarget.form;
          setDraft({ q: event.currentTarget.value, role: shown.role });
          clearTimeout(debounceRef.current);
          if (leaving) return;
          debounceRef.current = setTimeout(() => {
            debounceRef.current = undefined;
            // A departure can start before React draws its pending state.
            const state = router?.state;
            if (state && (state.navigation.location ?? state.location).pathname !== pathname)
              return;
            if (form !== null) search(form);
          }, 300);
        }}
      />
    </Form>
  );
}

export default function OrgMembersPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("org");
  const timeZone = useDeviceTimeZone();
  const [searchParams, setSearchParams] = useSearchParams();
  // A tab switch, a page turn or a search is an in-page move (D-242, D-478):
  // the root scrim stays away, the pressed tab's underline moves at once, and
  // the lens below the rail — the one `mt-3` box, whichever table it shows
  // (React keeps the same element across the two arms) — wears the wait over
  // the previous table. The resolver is total: every destination names a tab,
  // the default included.
  const move = useInPageTabMove((search) =>
    new URLSearchParams(search).get("tab") === "invites" ? "invites" : "members",
  );
  // The pending debounced search, if any: `undefined` once it fired or was
  // dropped, so the tool row can tell a landing that interrupts typing from
  // one that follows it.
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dropSearchDebounce = () => {
    clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = undefined;
  };
  const [inviteOpen, setInviteOpen] = useState(false);
  // The modal's door, and whether a completed bulk is closing the modal AND
  // landing on the invites tab: that close leaves focus alone and
  // the landing reads the tab; an Esc or a 0-created close returns to the
  // door, as a Radix trigger would (the door is a plain Button so the modal
  // can sit after the section).
  const inviteOpenRef = useRef<HTMLButtonElement>(null);
  const inviteLandingRef = useRef(false);
  const [roleStage, setRoleStage] = useState<RoleStage | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [csvErrors, setCsvErrors] = useState<
    { line: number; raw: string; reason: InviteCsvErrorReason }[]
  >([]);
  const csvFileRef = useRef<HTMLInputElement>(null);
  const roleHelpTriggerRef = useRef<HTMLButtonElement | null>(null);
  // "(?)" opens on keyboard focus as well as on a press (D-208). Controlled,
  // because Radix's trigger toggles on click and a pointer press gives the
  // button focus on its way to that click: the mark set at pointerdown keeps
  // that focus from opening the face first (which the click would then
  // close again). The mark is spent by the focus it covers or by the click;
  // an iOS tap, which never focuses a button, spends it in the click.
  const [roleHelpOpen, setRoleHelpOpen] = useState(false);
  const roleHelpPressRef = useRef(false);
  // The copy's own refusal (the wire's sentence, or the clipboard's): it
  // rides the same banner as the rail's errors and clears on the rail's
  // next completion.
  const [copyError, setCopyError] = useState<string | null>(null);
  const dateLabel = (value: string) => formatDate(new Date(value), timeZone, i18n.language);
  // With JS every form submits on the page's one fetcher rail (§1-6): the
  // discrete verbs confirm with one verb-specific completion toast each, the
  // router's default revalidation refreshes the lists, and the plain form
  // post stays as the no-JS leg (whose responses arrive through actionData
  // below). A suppressed-mail response carries ok AND `error` together
  // (ADR-0124) and fires no toast — the banner says why no mail went out.
  // A completed bulk closes the modal, switches to the invites tab (the
  // mock's landing) and says in one sentence whether every created
  // invitation was mailed or only created (D-169): no URL is drawn — the
  // row's menu copies it.
  const {
    data: saveData,
    busy,
    submitSave,
    submitPayload,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) => {
    // Cut off before the verdict: nothing settled, so the staged role and the
    // open dialog stay as they were for the retry (D-248 / R4).
    if (isTransportFailed(saved)) return null;
    setCopyError(null);
    // The rail is idle again with the revalidated list (or a refusal): a sent
    // stage has nothing left to hold; an armed question on another row stays.
    setRoleStage((stage) => (stage !== null && !stage.armed ? null : stage));
    if ("bulk" in saved) {
      setModalError(null);
      // CSV parse errors outlive the submission: the modal stays open so
      // the admin sees exactly which lines were excluded; a clean batch
      // closes it and lands on the invites tab (the mock's landing).
      const closing = csvErrors.length === 0;
      if (closing) setInviteOpen(false);
      // The invites tab is the landing when anything was created OR when an
      // address was refused for a standing pending row: the band's row is
      // then in view under it (D-218). The move names the tab it lands on,
      // so the tab is read once the modal is gone.
      if (saved.bulk.created > 0 || saved.bulk.failures.some((f) => f.pending !== undefined)) {
        inviteLandingRef.current = closing;
        setSearchParams(membersParamsWithTab("invites"), {
          preventScrollReset: true,
          ...landingOptions("org-members-tab-invites"),
        });
      }
      if (saved.error !== undefined || saved.bulk.created === 0) return null;
      return {
        title: t(
          saved.bulk.mailed === saved.bulk.created ? "members.invitedNote" : "members.createdNote",
          { total: saved.bulk.created },
        ),
        dedupeKey: "org-members-saved",
      };
    }
    if (!("intent" in saved) || ("error" in saved && saved.error !== undefined)) return null;
    // A module's intent: its completion carries the sentence, since the menu
    // that sent it — and the module's fragment in it — closed on the send.
    if ("note" in saved) return { title: saved.note, dedupeKey: "org-members-saved" };
    const titles = {
      changeRole: "members.roleChangedNote",
      remove: "members.removedNote",
      resendInvite: "members.resentNote",
      replaceInvite: "members.replacedNote",
      revokeInvite: "members.revokedNote",
    } as const;
    return { title: t(titles[saved.intent]), dedupeKey: "org-members-saved" };
  });
  // The in-flight face (§8, D-253) of the page's seven hands on the one rail:
  // while a send runs every hand is disabled (the rail ignores a second send
  // anyway; the face says so) and the ONE hand whose send it is wears `busy`.
  // Which hand was pressed is remembered from the rail's acceptance — an
  // ignored dispatch changes nothing — and forgotten once the rail idles. A
  // face that closes on acceptance (the in-menu confirms, the replace
  // popover) hands the spinner to the hand left standing — the row's ⋯, the
  // replace trigger; a one-press hand spins itself. A module's item in a
  // member row's menu sends on the same rail and leaves the same ⋯ standing. The role change's
  // trigger is a `Select` with no seat for a spinner: it disables as a field
  // and nothing spins (D-254). The Banner's resend is nobody's press: while
  // it runs only the Banner's own hand spins (D-360).
  const { pressed, press } = usePressedHand(busy);
  const submitHand = (hand: string) => (event: FormEvent<HTMLFormElement>) => {
    const accepted = submitSave(event);
    if (accepted) press(hand);
    return accepted;
  };
  const sendHand: SendHand = (hand) => (formData) => {
    const accepted = submitPayload(formData);
    if (accepted) press(hand);
    return accepted;
  };
  // The copy (D-169, ADR-0245): ask the wire for the row's URL and write it
  // to the clipboard. Safari grants clipboard writes only in the gesture's
  // own tick, so where `ClipboardItem` exists the write starts NOW with a
  // promise for the text; elsewhere (jsdom) the text is awaited first. It
  // never rides the fetcher rail — the response's VALUE has to reach the
  // clipboard, and the rail only revalidates.
  const copyInviteUrl = (invitationId: string) => {
    let refusal: string | null = null;
    // An (empty) form body: the root content-type gate admits only the two
    // form media types, and this wire reads no body at all.
    const inviteUrl = fetch(`/org/members/invitations/${invitationId}/url`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams(),
    })
      .then(async (response) => {
        const body = (await response.json().catch(() => ({}))) as InviteUrlResponse;
        if (!response.ok || typeof body.inviteUrl !== "string") {
          throw new InviteUrlRefused(body.error ?? t("common:error.message"));
        }
        return body.inviteUrl;
      })
      .catch((reason: unknown) => {
        refusal = reason instanceof InviteUrlRefused ? reason.message : t("common:error.message");
        throw reason;
      });
    const written =
      typeof ClipboardItem !== "undefined"
        ? navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": inviteUrl.then((url) => new Blob([url], { type: "text/plain" })),
            }),
          ])
        : inviteUrl.then((url) => navigator.clipboard.writeText(url));
    void written.then(
      () => {
        setCopyError(null);
        toast({ title: t("members.copiedNote"), dedupeKey: "org-members-saved" });
      },
      () => {
        // The wire's sentence when it refused; the clipboard's refusal
        // (permission denied, focus lost) is the generic one.
        setCopyError(refusal ?? t("common:error.message"));
      },
    );
  };
  // A send cut off before the verdict keeps the modal open with its addresses
  // (D-248) — read before the forbidden face's early return (hook order).
  const sendFailed = useSendFailed(saveData ?? actionData);
  if (loaderData.forbidden !== null) {
    return (
      <OrgForbidden
        reason={loaderData.forbidden}
        surface="members"
        organizationId={loaderData.organizationId}
      />
    );
  }
  const { tab, q, role, page, members, invites } = loaderData;
  const moduleData = webFragmentData(orgMembersRowMenuPoint, loaderData);
  const shownTab = move.pendingTab ?? tab;
  const pageHref = (target: number) => {
    const query = membersParamsWithPage(searchParams, target).toString();
    return query === "" ? "/org/members" : `/org/members?${query}`;
  };
  const roleLabels = orgRoleLabels(t);
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner left by an earlier no-JS post. Both legs
  // keep reporting into the same banner below, and the copy's own refusal
  // joins them there (it outranks a stale rail error until the next rail
  // completion clears it).
  const source = saveData ?? actionData;
  const railError = source !== undefined && "error" in source ? (source.error ?? null) : null;
  const error = copyError ?? railError;
  const sendFailedRetry = sendFailed === "own" ? { send: retry, busy } : undefined;
  // Refused entries of a bulk create (already staff, an unreadable line):
  // the error banner lists them as failed recipients (D-169).
  const failureRows = source !== undefined && "bulk" in source ? source.bulk.failures : [];
  const filtered = q !== "" || role !== undefined;
  const submitCsvEntries = (text: string) => {
    const roleByLabel = Object.fromEntries(
      Object.entries(roleLabels).map(([roleValue, label]) => [label, roleValue as OrgMemberRole]),
    );
    const result = parseInviteCsv(text, roleByLabel, [t("members.colEmail")]);
    setCsvErrors(result.errors);
    if (result.entries.length === 0) {
      setModalError(t("members.bulkEmptyError"));
      return;
    }
    if (result.entries.length > ORG_INVITE_BULK_MAX) {
      setModalError(t("members.bulkTooManyError", { max: ORG_INVITE_BULK_MAX }));
      return;
    }
    setModalError(null);
    const formData = new FormData();
    formData.set("intent", "bulkInvite");
    formData.set("entries", JSON.stringify(result.entries));
    sendHand("invite-csv")(formData);
  };
  return (
    <OrgPageFrame tab={t("members.title")}>
      {error !== null || failureRows.length > 0 ? (
        <Banner variant="error" data-testid="org-members-error">
          {error}
          {failureRows.length > 0 ? (
            <div className={error !== null ? "mt-2" : undefined} data-testid="org-invite-failures">
              <p className="m-0">{t("members.bulkFailedHeading")}</p>
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {failureRows.map((failure) =>
                  failure.pending !== undefined &&
                  failure.pending.role !== failure.pending.requestedRole ? (
                    // Pending under ANOTHER role (D-219): the row says which
                    // role stands and offers the one move the resend cannot
                    // make — re-issue under the role just asked for.
                    <li key={failure.email} className="flex flex-wrap items-center gap-2">
                      <span className="wrap-anywhere" data-testid="org-invite-failure-pending">
                        <span className="block">{failure.email}</span>
                        <span>
                          {t("members.pendingOtherRole", {
                            role: roleLabels[failure.pending.role],
                          })}
                        </span>
                      </span>
                      <InviteReplaceConfirm
                        email={failure.email}
                        pending={failure.pending}
                        roleLabels={roleLabels}
                        sendHand={sendHand}
                        disabled={busy}
                        sending={pressed === `replace:${failure.pending.invitationId}`}
                      />
                    </li>
                  ) : (
                    <li key={failure.email}>
                      <span className="block wrap-anywhere">{failure.email}</span>
                      <span>{failure.message}</span>
                    </li>
                  ),
                )}
              </ul>
            </div>
          ) : null}
        </Banner>
      ) : null}
      {sendFailed !== null ? (
        <SendFailedBanner retry={sendFailedRetry} data-testid="org-members-send-failed" />
      ) : null}
      <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <span className="ml-auto">
            <Button
              ref={inviteOpenRef}
              type="button"
              variant="solid"
              onClick={() => setInviteOpen(true)}
              data-testid="org-invite-open"
            >
              {t("members.inviteOpen")}
            </Button>
          </span>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          {/* The selected tab is URL-derived; each tab is its own list, so
              a switch drops the search, the filter, and the page. The tabs
              are links (no panel: the list below is the lens), so the rail
              is a LinkTabs, not a tablist. A pending debounced search
              belongs to the tab being left. */}
          <LinkTabs aria-label={t("members.tabsLabel")}>
            <LinkTab
              to={{ search: membersParamsWithTab("members").toString() }}
              current={shownTab === "members"}
              {...inPageMoveLinkProps()}
              onClick={dropSearchDebounce}
              data-testid="org-members-tab-members"
            >
              {t("members.tabMembers", { total: members.memberCount })}
            </LinkTab>
            <LinkTab
              to={{ search: membersParamsWithTab("invites").toString() }}
              current={shownTab === "invites"}
              {...inPageMoveLinkProps()}
              onClick={dropSearchDebounce}
              id="org-members-tab-invites"
              data-testid="org-members-tab-invites"
            >
              {t("members.tabInvites", { total: invites.pendingCount })}
            </LinkTab>
          </LinkTabs>
          <MembersToolRow
            key={tab}
            tab={tab}
            q={q}
            role={role}
            roleLabels={roleLabels}
            debounceRef={searchDebounceRef}
          />
        </div>
        {tab === "members" ? (
          <InPageLens move={move} className="mt-3" data-testid="members-lens">
            <PaginationRange
              total={members.total}
              pageSize={ORG_MEMBERS_PAGE_SIZE}
              page={page}
              shownCount={members.rows.length}
              className="mb-3"
            />
            {members.rows.length === 0 ? (
              <EmptyState
                frame={false}
                title={filtered ? t("members.noMatches") : t("members.empty")}
                className="mt-4"
                // empty-action-none: This page already offers invitations.
                action={null}
                data-testid="org-members-empty"
              />
            ) : (
              <Table
                overflowX={false}
                className={MEMBER_TABLE_CLASSES}
                style={
                  {
                    "--member-cols": MEMBER_TABLE_COLS,
                    "--member-row-cols": MEMBER_ROW_COLS,
                  } as CSSProperties
                }
                data-testid="org-members-table"
              >
                <TableHead className={MEMBER_HEAD_CLASSES}>
                  <TableRow className={MEMBER_HEAD_ROW_CLASSES}>
                    <TableHeaderCell className={NARROW_HIDDEN_CLASSES}>
                      {t("members.colName")}
                    </TableHeaderCell>
                    {/* Below `sm`, only the role header remains so staff can still
                        open role help from the list. */}
                    <TableHeaderCell className="max-sm:block max-sm:px-0 max-sm:pt-0 max-sm:pb-2">
                      <span className="inline-flex items-center gap-1">
                        {t("members.colRole")}
                        {/* Open-on-demand role help (never standing): a
                            Popover — Radix portals the face out of the
                            table, keeps it inside the viewport at every
                            width, and closes it on an outside press or
                            Escape with focus returned to the trigger. */}
                        <Popover open={roleHelpOpen} onOpenChange={setRoleHelpOpen}>
                          <PopoverTrigger asChild>
                            <button
                              ref={roleHelpTriggerRef}
                              type="button"
                              onPointerDown={() => {
                                roleHelpPressRef.current = true;
                              }}
                              onFocus={() => {
                                const pressed = roleHelpPressRef.current;
                                roleHelpPressRef.current = false;
                                if (!pressed) setRoleHelpOpen(true);
                              }}
                              onClick={() => {
                                roleHelpPressRef.current = false;
                              }}
                              // A press a scroll cancels never reaches focus
                              // or click, so it drops its mark here. Not on
                              // pointerleave: a touch tap fires pointerleave
                              // BEFORE the focus it gives the button (Android
                              // Chrome), and the mark must still cover that
                              // focus. A mark outlives its press only when
                              // the press gave no focus (the button already
                              // had it, or Safari, which never focuses a
                              // button on click) and no click followed; the
                              // next keyboard focus spends it unopened.
                              onPointerCancel={() => {
                                roleHelpPressRef.current = false;
                              }}
                              // `inline-flex`, not `inline`: a coarse pointer's
                              // min-size applies only to a box that is not
                              // inline (D-064); the fine box stays the glyph's.
                              className={cn(
                                "coarse-hit-target inline-flex cursor-pointer items-center justify-center rounded-input border-0 bg-transparent p-0 font-normal text-sub text-wire-text",
                                FOCUS_RING,
                              )}
                              data-testid="org-role-help-toggle"
                            >
                              (?)<span className="sr-only">{t("members.roleHelpLabel")}</span>
                            </button>
                          </PopoverTrigger>
                          <PopoverContent
                            side="bottom"
                            align="start"
                            collisionPadding={16}
                            // The face is prose with nothing to operate, so
                            // focus stays on "(?)" while it is open:
                            // Radix's default would move it
                            // into the face, where a FocusScope with no
                            // tabbable swallows Tab and Shift+Tab. From the
                            // trigger, Tab moves on and the focus outside
                            // closes the face.
                            onOpenAutoFocus={(event) => {
                              event.preventDefault();
                            }}
                            onCloseAutoFocus={(event) => {
                              // Radix's non-modal default leaves focus where an
                              // outside press landed. The §8 contract returns it
                              // to "(?)" — unless that press itself took focus
                              // the person can use (a select, a link: tabIndex
                              // 0). A press on plain text parks focus on the
                              // shell's tabIndex -1 canvas (#main-content), and
                              // Escape leaves it on the unmounted face — neither
                              // is a place the person chose, so both return.
                              event.preventDefault();
                              const active = document.activeElement;
                              const chosen =
                                active instanceof HTMLElement &&
                                active.isConnected &&
                                active.tabIndex >= 0;
                              if (!chosen) {
                                // The return is not a person's focus: cover it
                                // with the mark so the face does not reopen.
                                roleHelpPressRef.current = true;
                                roleHelpTriggerRef.current?.focus();
                                roleHelpPressRef.current = false;
                              }
                            }}
                            className="w-max max-w-(--radix-popover-content-available-width) p-3.5 text-left font-normal shadow-card"
                            data-testid="org-role-help"
                          >
                            {/* Two width ceilings: the Radix variable is the
                                room the viewport leaves, the inner cap the
                                reading width the box always had. */}
                            <div className="max-w-sm">
                              {/* Same order as the row's role select. */}
                              <p className="m-0 mb-1 text-fg text-sub">
                                <b>{roleLabels.admin}</b>
                                <span className="block">{t("members.roleHelpAdmin")}</span>
                              </p>
                              <p className="m-0 mb-1 text-fg text-sub">
                                <b>{roleLabels.member}</b>
                                <span className="block">{t("members.roleHelpMember")}</span>
                              </p>
                              <p className="m-0 text-fg text-sub">
                                <b>{roleLabels.evaluator}</b>
                                <span className="block">{t("members.roleHelpEvaluator")}</span>
                              </p>
                            </div>
                          </PopoverContent>
                        </Popover>
                      </span>
                    </TableHeaderCell>
                    <TableHeaderCell className={cn("text-right", NARROW_HIDDEN_CLASSES)}>
                      <span className="sr-only">{t("members.colActions")}</span>
                    </TableHeaderCell>
                  </TableRow>
                </TableHead>
                <TableBody className={MEMBER_BODY_CLASSES} data-testid="org-members-list">
                  {members.rows.map((member) => {
                    // Derived from the filter-independent admin count; the
                    // server's guardLastAdmin stays the final authority.
                    const isLastAdmin = member.role === "admin" && members.adminCount === 1;
                    const stage = roleStage?.personId === member.personId ? roleStage : null;
                    const armedStage = stage?.armed === true ? stage : null;
                    const armed = armedStage !== null;
                    return (
                      <TableRow
                        key={member.personId}
                        className={MEMBER_ROW_CLASSES}
                        data-testid={`org-member-${member.personId}`}
                      >
                        <TableCell className={cn(MEMBER_NAME_CELL_CLASSES, NARROW_CELL_CLASSES)}>
                          <span className="inline-flex items-center gap-2.5 max-sm:flex">
                            <PersonChipAvatar
                              name={member.name}
                              avatarUrl={member.avatarUrl}
                              className="size-7 text-meta"
                            />
                            <span className="min-w-0">
                              <span className="block wrap-anywhere font-semibold">
                                {member.name}
                              </span>
                              <span className="block wrap-anywhere text-fg-muted text-sub">
                                {member.email ?? t("members.noEmail")}
                              </span>
                            </span>
                          </span>
                        </TableCell>
                        <TableCell
                          className={cn(
                            armed ? MEMBER_ROLE_CELL_ARMED_CLASSES : MEMBER_ROLE_CELL_IDLE_CLASSES,
                            NARROW_CELL_CLASSES,
                          )}
                        >
                          {isLastAdmin ? (
                            <>
                              <span data-testid={`org-member-role-${member.personId}`}>
                                {roleLabels.admin}
                              </span>
                              <p
                                className="m-0 mt-0.5 text-fg-faint text-sub"
                                data-testid={`org-last-admin-note-${member.personId}`}
                              >
                                {t("members.lastAdminNote")}
                              </p>
                            </>
                          ) : (
                            // Moving the select stages the role and opens the
                            // inline confirm in its place (D-199): nothing is
                            // sent until confirmation. Cancel and Escape put the
                            // saved role back (focus returns to the select),
                            // and the question says who, from what to what,
                            // and what they will then see.
                            <Form
                              method="post"
                              className={armed ? "w-full" : "max-sm:w-fit"}
                              onSubmit={(event) => {
                                if (armedStage === null) {
                                  event.preventDefault();
                                  return;
                                }
                                if (submitHand(`role:${member.personId}`)(event)) {
                                  setRoleStage({ ...armedStage, armed: false });
                                }
                              }}
                            >
                              <input type="hidden" name="intent" value="changeRole" />
                              <input type="hidden" name="personId" value={member.personId} />
                              {/* The select leaves the DOM while the band is
                                  open, so the staged role rides a hidden field. */}
                              {armedStage !== null ? (
                                <input type="hidden" name="role" value={armedStage.role} />
                              ) : null}
                              <Confirm
                                triggerArms={false}
                                armed={armed}
                                onArmedChange={(next) => {
                                  if (!next) setRoleStage(null);
                                }}
                                className="w-full"
                                question={
                                  armedStage !== null ? (
                                    <span
                                      data-testid={`org-member-role-question-${member.personId}`}
                                    >
                                      {t("members.roleQuestion", {
                                        name: member.name,
                                        from: roleLabels[member.role],
                                        to: roleLabels[armedStage.role],
                                        effect: t(ROLE_EFFECT_KEYS[armedStage.role]),
                                      })}
                                    </span>
                                  ) : undefined
                                }
                                trigger={
                                  <Select
                                    name="role"
                                    variant="compact"
                                    value={stage?.role ?? member.role}
                                    disabled={busy}
                                    aria-label={t("members.roleSelectLabel", { name: member.name })}
                                    data-testid={`org-member-role-select-${member.personId}`}
                                    onChange={(event) => {
                                      const next = event.currentTarget.value as OrgMemberRole;
                                      setRoleStage(
                                        next === member.role
                                          ? null
                                          : { personId: member.personId, role: next, armed: true },
                                      );
                                    }}
                                  >
                                    {ORG_MEMBER_ROLES.map((value) => (
                                      <option key={value} value={value}>
                                        {roleLabels[value]}
                                      </option>
                                    ))}
                                  </Select>
                                }
                              >
                                <Button
                                  type="submit"
                                  size="sm"
                                  disabled={busy}
                                  data-testid={`org-member-role-confirm-${member.personId}`}
                                >
                                  {t("members.roleConfirm")}
                                </Button>
                              </Confirm>
                            </Form>
                          )}
                        </TableCell>
                        <TableCell className={cn(MEMBER_ACTION_CELL_CLASSES, NARROW_CELL_CLASSES)}>
                          {isLastAdmin ? null : (
                            <MemberRowMenu
                              personId={member.personId}
                              name={member.name}
                              sendHand={sendHand}
                              disabled={busy}
                              sending={
                                pressed === `remove:${member.personId}` ||
                                pressed === `module:${member.personId}`
                              }
                              moduleData={moduleData}
                            />
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
            <Pagination
              page={page}
              pageCount={pageCountOf(members.total, ORG_MEMBERS_PAGE_SIZE)}
              hrefFor={pageHref}
              inPageMove
              className="mt-4"
            />
          </InPageLens>
        ) : (
          <InPageLens move={move} className="mt-3" data-testid="members-lens">
            <PaginationRange
              total={invites.total}
              pageSize={ORG_MEMBERS_PAGE_SIZE}
              page={page}
              shownCount={invites.rows.length}
              className="mb-3"
            />
            {invites.rows.length === 0 ? (
              <EmptyState
                frame={false}
                title={filtered ? t("members.invitesNoMatches") : t("members.invitesEmpty")}
                className="mt-4"
                // empty-action-none: No invitations await action. Invite is already available.
                action={null}
                data-testid="org-invites-empty"
              />
            ) : (
              <div className={INVITE_BOX_CLASSES} data-testid="org-invites-box">
                <Table
                  overflowX={false}
                  className={INVITE_TABLE_CLASSES}
                  data-testid="org-invites-table"
                >
                  {/* No header survives in the stack: the stacked row says
                    the invitation date and expiry itself where the column heads no
                    longer do. */}
                  <TableHead className={INVITE_HEAD_CLASSES}>
                    <TableRow>
                      <TableHeaderCell className={INVITE_ONE_LINE_CLASSES}>
                        {t("members.colEmail")}
                      </TableHeaderCell>
                      <TableHeaderCell className={INVITE_ONE_LINE_CLASSES}>
                        {t("members.colRole")}
                      </TableHeaderCell>
                      <TableHeaderCell className={INVITE_ONE_LINE_CLASSES}>
                        {t("members.colInvitedAt")}
                      </TableHeaderCell>
                      <TableHeaderCell className={INVITE_ONE_LINE_CLASSES}>
                        {t("members.colExpiresAt")}
                      </TableHeaderCell>
                      <TableHeaderCell className="text-right">
                        <span className="sr-only">{t("members.colActions")}</span>
                      </TableHeaderCell>
                    </TableRow>
                  </TableHead>
                  <TableBody className={INVITE_BODY_CLASSES} data-testid="org-invites-list">
                    {invites.rows.map((invitation) => (
                      <TableRow
                        key={invitation.invitationId}
                        className={NARROW_INVITE_ROW_CLASSES}
                        style={{ "--invite-row-cols": NARROW_INVITE_ROW_COLS } as CSSProperties}
                        data-testid={`org-invite-${invitation.invitationId}`}
                      >
                        <TableCell
                          className={cn(
                            "wrap-anywhere font-semibold @max-2xl:col-span-2 @max-2xl:row-start-1 @max-2xl:min-w-0",
                            INVITE_CELL_CLASSES,
                            NARROW_INVITE_FIRST_LINE_CLASSES,
                          )}
                        >
                          {invitation.email}
                        </TableCell>
                        <TableCell
                          className={cn(
                            "@max-2xl:col-start-1 @max-2xl:row-start-2",
                            INVITE_ONE_LINE_CLASSES,
                            INVITE_CELL_CLASSES,
                            NARROW_INVITE_META_CLASSES,
                          )}
                        >
                          {roleLabels[invitation.role]}
                        </TableCell>
                        <TableCell
                          className={cn(
                            "@max-2xl:col-span-2 @max-2xl:col-start-2 @max-2xl:row-start-2",
                            INVITE_ONE_LINE_CLASSES,
                            INVITE_CELL_CLASSES,
                            NARROW_INVITE_META_CLASSES,
                          )}
                        >
                          {/* Drawn only where the column head is not: the
                            separator and the head's own word before the date.
                            `whitespace-pre-wrap` keeps the separator's leading
                            space, which the line start would otherwise fold,
                            and still lets the line break between the words.
                            The date after it is one box in the stack: where the
                            line has no room it moves to the next line whole. */}
                          <span
                            className={NARROW_INVITE_LABEL_CLASSES}
                            data-testid={`org-invite-invited-at-label-${invitation.invitationId}`}
                          >
                            {" · "}
                            {t("members.colInvitedAt")}{" "}
                          </span>
                          <span className={NARROW_INVITE_DATE_CLASSES}>
                            {dateLabel(invitation.invitedAt)}
                          </span>
                        </TableCell>
                        <TableCell
                          className={cn(
                            "@max-2xl:col-span-2 @max-2xl:col-start-2 @max-2xl:row-start-3",
                            INVITE_ONE_LINE_CLASSES,
                            INVITE_CELL_CLASSES,
                            NARROW_INVITE_META_CLASSES,
                          )}
                        >
                          {/* The expiry is the server's verdict (`expired`, the
                            same SQL clock as `copyable`), never the browser's:
                            an expired invitation shows Expired instead of a date. A live
                            one shows its expiry date without a chip (D-257). */}
                          <span
                            className={NARROW_INVITE_LABEL_CLASSES}
                            data-testid={`org-invite-expires-at-label-${invitation.invitationId}`}
                          >
                            {" · "}
                            {invitation.expired ? null : `${t("members.colExpiresAt")} `}
                          </span>
                          {invitation.expired ? (
                            <StateChip
                              tone="closed"
                              data-testid={`org-invite-expired-${invitation.invitationId}`}
                            >
                              {t("members.expiredChip")}
                            </StateChip>
                          ) : (
                            <span className={NARROW_INVITE_DATE_CLASSES}>
                              {dateLabel(invitation.expiresAt)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell
                          className={cn(
                            "text-right @max-2xl:col-start-3 @max-2xl:row-start-1 @max-2xl:pl-2",
                            INVITE_CELL_CLASSES,
                            NARROW_INVITE_FIRST_LINE_CLASSES,
                          )}
                        >
                          <InviteRowMenu
                            invitationId={invitation.invitationId}
                            email={invitation.email}
                            copyable={invitation.copyable}
                            sendHand={sendHand}
                            disabled={busy}
                            sending={
                              pressed === `resend:${invitation.invitationId}` ||
                              pressed === `revoke:${invitation.invitationId}`
                            }
                            copyUrl={copyInviteUrl}
                          />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            <Pagination
              page={page}
              pageCount={pageCountOf(invites.total, ORG_MEMBERS_PAGE_SIZE)}
              hrefFor={pageHref}
              inPageMove
              className="mt-4"
            />
          </InPageLens>
        )}
      </section>
      <Dialog
        open={inviteOpen}
        onOpenChange={(open) => {
          setInviteOpen(open);
          if (!open) {
            setModalError(null);
            setCsvErrors([]);
          }
        }}
      >
        {inviteOpen && (
          <DialogContent
            data-testid="org-invite-modal"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              // A landing follows this close: the invites tab takes focus
              // instead of the door, so the switch is read once.
              if (inviteLandingRef.current) {
                inviteLandingRef.current = false;
                return;
              }
              inviteOpenRef.current?.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>{t("members.inviteModalTitle")}</DialogTitle>
            </DialogHeader>
            {modalError !== null || error !== null ? (
              <Banner variant="error" className="mb-3" data-testid="org-invite-modal-error">
                {modalError ?? error}
              </Banner>
            ) : null}
            {sendFailed !== null ? (
              <SendFailedBanner className="mb-3" retry={sendFailedRetry} />
            ) : null}
            <Form
              method="post"
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                // Client gate mirrors the server's: non-empty, ≤ the bulk
                // bound. The plain post stays the no-JS leg (same gates
                // server-side).
                const emails = String(new FormData(event.currentTarget).get("emails") ?? "")
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter((line) => line !== "");
                if (emails.length === 0) {
                  event.preventDefault();
                  setModalError(t("members.bulkEmptyError"));
                  return;
                }
                if (emails.length > ORG_INVITE_BULK_MAX) {
                  event.preventDefault();
                  setModalError(t("members.bulkTooManyError", { max: ORG_INVITE_BULK_MAX }));
                  return;
                }
                setModalError(null);
                setCsvErrors([]);
                submitHand("invite")(event);
              }}
            >
              <input type="hidden" name="intent" value="bulkInvite" />
              <Field label={t("members.inviteEmailsLabel")}>
                <Textarea
                  name="emails"
                  rows={4}
                  placeholder={t("members.inviteEmailsPlaceholder")}
                  disabled={busy}
                  data-testid="org-invite-emails"
                />
              </Field>
              <Field label={t("members.roleLabel")}>
                <Select
                  name="role"
                  defaultValue="member"
                  disabled={busy}
                  data-testid="org-invite-role"
                >
                  {ORG_MEMBER_ROLES.map((value) => (
                    <option key={value} value={value}>
                      {roleLabels[value]}
                    </option>
                  ))}
                </Select>
              </Field>
              {csvErrors.length > 0 ? (
                <div data-testid="org-invite-csv-errors">
                  <p className="m-0 text-error-text text-sub">{t("members.csvErrorsHeading")}</p>
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {csvErrors.map((csvError) => (
                      <li key={csvError.line} className="text-error-text text-sub">
                        {t("members.csvErrorLine", {
                          line: csvError.line,
                          raw: csvError.raw,
                          reason: t(CSV_REASON_KEYS[csvError.reason]),
                        })}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <p className="m-0 text-fg-muted text-sub">{t("members.inviteExpiryNote")}</p>
              <DialogFooter className="mt-0">
                <Button
                  type="button"
                  onClick={() => csvFileRef.current?.click()}
                  disabled={busy}
                  busy={pressed === "invite-csv"}
                  data-testid="org-invite-csv"
                >
                  {t("members.inviteCsv")}
                </Button>
                <Button
                  type="submit"
                  variant="solid"
                  disabled={busy}
                  busy={pressed === "invite"}
                  data-testid="org-invite-submit"
                >
                  {t("members.inviteSubmitBulk")}
                </Button>
              </DialogFooter>
            </Form>
            {/* The CSV leg is JS-only by construction (FileReader): parsed
                client-side into the same entry list, refused lines listed
                above and EXCLUDED from the submission. */}
            <input
              type="file"
              accept=".csv,text/csv"
              ref={csvFileRef}
              className="hidden"
              data-testid="org-invite-csv-file"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file === undefined) return;
                void file.text().then(submitCsvEntries);
              }}
            />
          </DialogContent>
        )}
      </Dialog>
    </OrgPageFrame>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
