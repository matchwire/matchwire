import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Form } from "react-router";
import type { SubmitSaveOptions } from "../../lib/use-in-page-save";
import { Button } from "../ui/button";
import { Confirm } from "../ui/confirm";
import { EmptyState } from "../ui/empty-state";
import { useKeptHand } from "../ui/kept-hand";
import {
  OrganizationSearchCombobox,
  type OrganizationSearchSelection,
} from "../ui/organization-search-combobox";
import { PrivacyShieldGlyph } from "./privacy-shield-glyph";

/**
 * Keep named and registered companies in one list so a candidate can recognize an
 * exclusion after it becomes bound to an organization (ADR-0137).
 */

/** One near registration under a name-only row. */
interface RefusalSuggestionView {
  /** The near org (`organizations.id`) — the answer's key. */
  organizationId: string;
  /** The org's live official name — the primary display. */
  officialName: string;
  /** The declared known name the nearness came through, only when the official name is not itself near. */
  matchedName?: string;
}

export interface RefusalRowView {
  /** The refusal's own row id (`candidate_refusals.id`) — the row and revoke key. */
  id: string;
  /** The person's own words — the row's primary display. */
  companyName: string;
  /** The bound org's LIVE official name, or null for a name-only row. */
  officialName: string | null;
  /** The near registrations under a name-only row; absent or empty renders the row as before. */
  suggestions?: RefusalSuggestionView[];
}

// Rows inside the section card (D-110): ②'s bordered-row grammar — a top
// rule, 12px above and below, the first row without a rule.
const LIST_CLASSES = "m-0 flex list-none flex-col p-0";
const ENTRY_CLASSES = "border-border-soft border-t py-3 first:border-t-0";

export function RefusalSection({
  rows,
  derived = [],
  busy,
  pressed,
  submitHand,
}: {
  /** Active refusal rows, oldest first. */
  rows: RefusalRowView[];
  /**
   * DERIVED rows: the person's current-employer names, computed
   * from the work history at load time — key-folded and key-ordered by the
   * loader. Rendered BEFORE the manual rows (the canonical mock's order),
   * name only, and with NO revoke control: nothing is stored, so the one
   * way out is editing the work history itself.
   */
  derived?: string[];
  /**
   * Whether the host page's one rail carries a send (any hand's, the ①
   * selects' included): every hand here is disabled meanwhile (D-363).
   */
  busy: boolean;
  /** The key of the hand whose send the rail carries — that hand alone spins. */
  pressed: string | null;
  /**
   * The host page's fetcher-rail submit (design README §1-6) under the
   * pressed hand's key. Returns whether the submission dispatched — local
   * state resets only then, so an ignored in-flight submission keeps the
   * picker and confirmation state intact. `options` tells the rail how its
   * retry reads the form again (Add empties its own field as it sends).
   */
  submitHand: (
    hand: string,
    options?: SubmitSaveOptions,
  ) => (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("settings");
  // Two-step confirmation for revoke (match exposure widens): the first
  // click opens the confirm block; only its explicit confirm submits.
  const [confirmingRevokeFor, setConfirmingRevokeFor] = useState<string | null>(null);
  const [adding, setAdding] = useState<OrganizationSearchSelection | null>(null);
  // Add empties its own field as it sends, so it is unavailable from that
  // press on whatever the answer: the person who pressed it with the focus on
  // it keeps their place until they move on. Never forgotten on an answer —
  // none leaves this hand available (the Banner's hand resends a cut-off add:
  // the rail keeps what was sent, not the emptied field).
  const { kept, keep, release } = useKeptHand<"add">();
  return (
    <div className="flex flex-col gap-3" data-testid="refusals">
      <p className="m-0 text-body text-fg">{t("refusals.lead")}</p>

      {derived.length === 0 && rows.length === 0 ? (
        <EmptyState
          frame={false}
          visual={<PrivacyShieldGlyph />}
          title={t("refusals.empty")}
          description={t("refusals.emptyDescription")}
          // empty-action-none: The add form follows immediately, so skip a duplicate action.
          action={null}
          data-testid="refusals-empty"
        />
      ) : (
        <ul className={LIST_CLASSES} data-testid="refusals-rows">
          {/* Derived rows first (the mock's order): the person's own words
              only — no annotation, no revoke control. Nothing is stored, so
              the way out is ending the tenure in the work history, and the
              row disappears on the next load by itself. */}
          {derived.map((name) => (
            <li
              key={`derived:${name}`}
              className={ENTRY_CLASSES}
              data-testid={`refusals-derived-${name}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span
                  className="wrap-anywhere font-medium text-body text-fg"
                  data-testid="refusals-derived-name"
                >
                  {name}
                </span>
              </div>
            </li>
          ))}
          {rows.map((row) => (
            <li key={row.id} className={ENTRY_CLASSES} data-testid={`refusals-row-${row.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                {/* The quiet annotation: the bound org's live official name,
                    only when it reads differently from the person's words.
                    A name-only row (and an identical spelling) renders the
                    words alone — the same DOM as before the annotation
                    existed. */}
                {row.officialName !== null && row.officialName !== row.companyName ? (
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    <span className="wrap-anywhere font-medium text-body text-fg">
                      {row.companyName}
                    </span>
                    <span
                      className="wrap-anywhere text-fg-muted text-meta"
                      data-testid={`refusals-official-${row.id}`}
                    >
                      {t("refusals.officialNote", { officialName: row.officialName })}
                    </span>
                  </span>
                ) : (
                  <span
                    className="wrap-anywhere font-medium text-body text-fg"
                    data-testid={`refusals-name-${row.id}`}
                  >
                    {row.companyName}
                  </span>
                )}
                <Confirm
                  className="w-full"
                  armed={confirmingRevokeFor === row.id}
                  onArmedChange={(next) => setConfirmingRevokeFor(next ? row.id : null)}
                  // The accepted revoke folds the question, so the trigger it
                  // folds back to wears the send (D-253's reading).
                  trigger={
                    <Button
                      size="sm"
                      disabled={busy}
                      busy={pressed === `revoke:${row.id}`}
                      data-testid={`refusals-revoke-${row.id}`}
                    >
                      {t("refusals.revoke")}
                    </Button>
                  }
                  question={t("refusals.revokeQuestion", {
                    organizationName: row.companyName,
                  })}
                >
                  <Form
                    method="post"
                    className="inline-flex"
                    onSubmit={(event) => {
                      if (submitHand(`revoke:${row.id}`)(event)) setConfirmingRevokeFor(null);
                    }}
                  >
                    <input type="hidden" name="_action" value="revoke-refusal" />
                    <input type="hidden" name="refusalId" value={row.id} />
                    <Button
                      type="submit"
                      variant="solid"
                      size="sm"
                      disabled={busy}
                      data-testid={`refusals-revoke-confirm-${row.id}`}
                    >
                      {t("refusals.revokeConfirm")}
                    </Button>
                  </Form>
                </Confirm>
              </div>
              {/* The suggestion lane: only under a name-only row that
                  has near registrations; a bound row and a row nothing is
                  near to render the same DOM as before the lane existed. */}
              {row.officialName === null && (row.suggestions?.length ?? 0) > 0 ? (
                <div
                  className="mt-3 flex flex-col gap-2"
                  data-testid={`refusals-suggest-${row.id}`}
                >
                  <p className="m-0 text-fg-muted text-meta">{t("refusals.suggestQuestion")}</p>
                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {row.suggestions?.map((suggestion) => (
                      <li
                        key={suggestion.organizationId}
                        className="flex flex-wrap items-center justify-between gap-2"
                        data-testid={`refusals-suggest-org-${row.id}-${suggestion.organizationId}`}
                      >
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span
                            id={`refusals-suggest-name-${row.id}-${suggestion.organizationId}`}
                            className="text-body text-fg"
                          >
                            {suggestion.officialName}
                          </span>
                          {suggestion.matchedName !== undefined ? (
                            <span
                              className="text-fg-muted text-meta"
                              data-testid={`refusals-suggest-known-${row.id}-${suggestion.organizationId}`}
                            >
                              {t("refusals.suggestKnownAs", {
                                matchedName: suggestion.matchedName,
                              })}
                            </span>
                          ) : null}
                        </span>
                        <span className="flex gap-2">
                          <Form
                            method="post"
                            className="inline-flex"
                            onSubmit={submitHand(`confirm:${row.id}:${suggestion.organizationId}`)}
                          >
                            <input type="hidden" name="_action" value="confirm-suggestion" />
                            <input type="hidden" name="refusalId" value={row.id} />
                            <input
                              type="hidden"
                              name="organizationId"
                              value={suggestion.organizationId}
                            />
                            <Button
                              type="submit"
                              size="sm"
                              disabled={busy}
                              busy={pressed === `confirm:${row.id}:${suggestion.organizationId}`}
                              aria-describedby={`refusals-suggest-name-${row.id}-${suggestion.organizationId}`}
                              data-testid={`refusals-suggest-yes-${row.id}-${suggestion.organizationId}`}
                            >
                              {t("refusals.suggestYes")}
                            </Button>
                          </Form>
                          <Form
                            method="post"
                            className="inline-flex"
                            onSubmit={submitHand(`dismiss:${row.id}:${suggestion.organizationId}`)}
                          >
                            <input type="hidden" name="_action" value="dismiss-suggestion" />
                            <input
                              type="hidden"
                              name="organizationId"
                              value={suggestion.organizationId}
                            />
                            <Button
                              type="submit"
                              size="sm"
                              disabled={busy}
                              busy={pressed === `dismiss:${row.id}:${suggestion.organizationId}`}
                              aria-describedby={`refusals-suggest-name-${row.id}-${suggestion.organizationId}`}
                              data-testid={`refusals-suggest-no-${row.id}-${suggestion.organizationId}`}
                            >
                              {t("refusals.suggestNo")}
                            </Button>
                          </Form>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <section className="flex flex-col gap-2.5">
        <h3 id="refusals-add-heading" className="m-0 font-bold text-body text-fg">
          {t("refusals.addHeading")}
        </h3>
        {/* The h3 names the form (a `form` landmark Add a company), so the
            submit reads as Add under Add a company — the verb alone on the
            face, the context from the heading (README §12). The search box
            and the button wear the one control height ①'s selects wear. */}
        <Form
          method="post"
          aria-labelledby="refusals-add-heading"
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            if (submitHand("add", { resend: "as-sent" })(event)) {
              keep("add", event.currentTarget);
              setAdding(null);
            }
          }}
        >
          <input type="hidden" name="_action" value="add-refusal" />
          <div className="w-72 max-w-full">
            <OrganizationSearchCombobox
              orgFieldName="refusedOrgId"
              nameFieldName="companyName"
              value={adding}
              onChange={setAdding}
              label={t("refusals.addLabel")}
              placeholder={t("refusals.addPlaceholder")}
              createLabel={(text) => t("refusals.createOption", { name: text })}
              inputClassName="h-control text-meta"
              data-testid="refusals-picker"
            />
          </div>
          <Button
            type="submit"
            size="control-compact"
            disabled={adding === null || busy}
            busy={pressed === "add"}
            keepsFocus={kept === "add"}
            onBlur={(event) => release("add", event.currentTarget)}
            data-testid="refusals-add"
          >
            {t("refusals.addSubmit")}
          </Button>
        </Form>
      </section>
    </div>
  );
}
