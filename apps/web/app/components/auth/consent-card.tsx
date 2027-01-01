import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { consentOptions } from "../../auth/consent-tier";
import { RadioGroup, Radio } from "../ui/checkbox";
import { Form, useNavigation } from "react-router";
import {
  SYMBOL_PADS,
  SYMBOL_PATH_D,
  SYMBOL_STROKE_WIDTH,
  SYMBOL_VIEW_BOX,
} from "../brand-geometry.generated";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Chip } from "../ui/chip";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../ui/disclosure";
import { ConsentExchangeGlyph } from "./consent-icons";

/**
 * The presentation skeleton of the MCP connect-time consent screen (option A): connection
 * glyph, title + lead, connected-account row, purpose
 * summary, progressive scope disclosure, trust frame, and the decision
 * buttons. Everything it draws — copy, glyphs, groups, testid prefixes —
 * arrives as realm data through props: the component knows neither realm nor
 * scope vocabulary, so the org face mounts the same skeleton with
 * its own data. Loaders/actions/stored-grant reads stay in the routes.
 *
 * Layout: one column, and the entrance frame's wide variant unlocks the
 * two-pane split at `lg` (left = who/where, right = permissions/decision).
 */

interface ConsentScopeRowData {
  /** Raw scope string — the testid suffix (`:` → `_`) and the React key. */
  scope: string;
  label: string;
}

export interface ConsentGroupData {
  /** Stable group id (React key + testid suffix). */
  id: string;
  icon: ReactNode;
  name: string;
  /** Permission chip such as read or read and update. The fallback group omits it. */
  verb?: string;
  scopes: ConsentScopeRowData[];
}

export interface ConsentPurposeData {
  /** Stable row id (React key). */
  id: string;
  icon: ReactNode;
  text: string;
  note?: string;
}

export interface ConsentTrustRowData {
  /** Stable row id (React key + testid suffix). */
  id: string;
  icon: ReactNode;
  text: string;
}

/** Read the browser's selection on hydration, before updating the permission list. */
export function useConsentChoice(scopes: readonly string[], busy: boolean, retryRead: boolean) {
  const { t } = useTranslation("auth");
  const options = consentOptions(scopes);
  const input = useRef<HTMLInputElement>(null);
  const [read, setRead] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    setRead(input.current?.checked ?? false);
  }, []);
  return {
    granted: (read ?? retryRead) && options.read ? options.read : options.full,
    choice: options.read && (
      <RadioGroup
        label={t("oauthConsent.choice.label")}
        className="mb-4"
        hint={read === null ? t("oauthConsent.choice.beforeLoad") : undefined}
      >
        <Radio
          name="tier"
          value="full"
          defaultChecked={!retryRead}
          disabled={busy}
          onChange={() => setRead(false)}
        >
          {t("oauthConsent.choice.full")}
        </Radio>
        <Radio
          ref={input}
          name="tier"
          value="read"
          defaultChecked={retryRead}
          disabled={busy}
          onChange={() => setRead(true)}
        >
          {t("oauthConsent.choice.read")}
        </Radio>
      </RadioGroup>
    ),
  };
}

export interface ConsentCardProps {
  screen: string;
  choice: ReactNode;
  /** Prefix for the card's own testids (`oauth-consent` / `org-oauth-consent`). */
  testIdPrefix: string;
  /** Prefix for per-scope row testids (`oauth-scope` / `org-oauth-scope`). */
  scopeTestIdPrefix: string;
  /** Client tile glyph — the client name's first character, or null (generic mark). */
  clientInitial: string | null;
  title: string;
  lead: string;
  account: {
    /** Avatar initial — the account display name's first character. */
    initial: string;
    name: string;
    realmChip: string;
    /** Second line under the name; omitted when the name IS the email. */
    email?: string;
  };
  purposes: ConsentPurposeData[];
  /** Disclosure label, count included (grant's actual scope count). */
  revealLabel: string;
  groups: ConsentGroupData[];
  /** Keepalive line inside the disclosure, or null (grant without offline_access). */
  keepalive: { scope: string; text: string } | null;
  trust: ConsentTrustRowData[];
  error: ReactNode | null;
  /** The signed authorize query the decision posts back (`oauth_query`). */
  grant: string;
  /**
   * Further hidden fields the decision posts beside the grant, by name — what
   * the mounting route needs to know about the screen it drew. Not rendered.
   */
  decisionFields?: Readonly<Record<string, string>>;
  approveLabel: string | null;
  denyLabel: string;
  busy: boolean;
}

/** The client⇄matchwire handshake glyph row (decorative). */
function Handshake({ clientInitial }: { clientInitial: string | null }) {
  return (
    <div aria-hidden="true" className="mb-4 flex items-center justify-center lg:justify-start">
      <span className="flex size-13 flex-none items-center justify-center rounded-row border border-border bg-surface font-bold text-fg text-page shadow-card">
        {clientInitial ?? "?"}
      </span>
      <span className="relative h-0.5 w-14 flex-none border-border border-t-2 border-dashed">
        <span className="-translate-x-1/2 -translate-y-1/2 absolute top-0 left-1/2 flex size-5.5 items-center justify-center rounded-full bg-wire-tint text-wire-text">
          <ConsentExchangeGlyph className="size-3" />
        </span>
      </span>
      <span className="flex size-13 flex-none items-center justify-center rounded-row border border-border bg-surface text-wire shadow-card">
        <svg aria-hidden="true" viewBox={SYMBOL_VIEW_BOX} className="size-7.5">
          <path
            d={SYMBOL_PATH_D}
            fill="none"
            stroke="currentColor"
            strokeWidth={SYMBOL_STROKE_WIDTH}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {SYMBOL_PADS.map((pad) => (
            <circle
              key={`${pad.cx},${pad.cy}`}
              cx={pad.cx}
              cy={pad.cy}
              r={pad.r}
              fill="currentColor"
            />
          ))}
        </svg>
      </span>
    </div>
  );
}

export function ConsentCard({
  testIdPrefix,
  scopeTestIdPrefix,
  clientInitial,
  title,
  lead,
  account,
  purposes,
  revealLabel,
  groups,
  keepalive,
  trust,
  error,
  grant,
  screen,
  choice,
  decisionFields,
  approveLabel,
  denyLabel,
  busy,
}: ConsentCardProps) {
  const { t } = useTranslation("auth");
  const scopeTestId = (scope: string) => `${scopeTestIdPrefix}-${scope.replaceAll(":", "_")}`;
  // Which of the two hands is being sent: only that one spins and keeps the
  // focus; the other is disabled beside it.
  const sending = useNavigation().formData?.get("_action");
  return (
    <Card padding="lg" className="w-full lg:flex lg:gap-12 lg:p-10">
      {/* Pane 1: who is connecting, to which account. */}
      <div className="lg:w-84 lg:flex-none">
        <Handshake clientInitial={clientInitial} />
        <h1 className="text-center font-bold text-fg text-section lg:text-left">{title}</h1>
        <p
          className="mt-1.5 text-center text-fg-muted text-meta lg:text-left"
          data-testid={`${testIdPrefix}-lead`}
        >
          {lead}
        </p>
        <div
          className="mt-4 flex items-center gap-2.5 rounded-slot bg-ink-tint px-3 py-2.5"
          data-testid={`${testIdPrefix}-account`}
        >
          <span
            aria-hidden="true"
            className="flex size-7.5 flex-none items-center justify-center rounded-full bg-wire-tint font-bold text-meta text-wire-text"
          >
            {account.initial}
          </span>
          <span className="min-w-0 flex-1 text-meta leading-snug">
            <span className="font-semibold text-fg">
              {account.name}{" "}
              <Chip tier={1} className="align-middle" data-testid={`${testIdPrefix}-realm`}>
                {account.realmChip}
              </Chip>
            </span>
            {account.email === undefined ? null : (
              <span className="block break-all text-fg-muted text-sub">{account.email}</span>
            )}
          </span>
        </div>
      </div>
      {/* Pane 2: permissions and the decision. */}
      <Form method="post" className="mt-5 lg:mt-0 lg:flex lg:min-w-0 lg:flex-1 lg:flex-col">
        <input type="hidden" name="screen" value={screen} />
        {error !== null ? (
          <Banner variant="error" className="mb-3">
            {error}
          </Banner>
        ) : null}
        {choice}
        <ul data-testid={`${testIdPrefix}-summary`} className="flex flex-col gap-2.5">
          {purposes.map((purpose) => (
            <li key={purpose.id} className="flex items-start gap-2.5 text-fg text-meta">
              <span
                aria-hidden="true"
                className="mt-0.5 flex size-7.5 flex-none items-center justify-center rounded-tile bg-ink-tint text-fg-muted"
              >
                {purpose.icon}
              </span>
              <span className="whitespace-pre-line pt-1 leading-normal">
                {purpose.text}
                {purpose.note === undefined ? null : (
                  <span className="block text-fg-faint text-sub">{purpose.note}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
        <Disclosure>
          {approveLabel === null ? null : (
            <DisclosureTrigger
              className="mt-3.5 text-fg-muted text-sub underline underline-offset-2"
              data-testid={`${testIdPrefix}-scopes-toggle`}
            >
              {revealLabel}
            </DisclosureTrigger>
          )}
          <DisclosureContent>
            <div className="mt-1.5 flex flex-col border-border-soft border-t">
              {groups.map((group) => (
                <Disclosure key={group.id}>
                  <div className="border-border-soft border-b">
                    <DisclosureTrigger
                      className="w-full gap-2.5 py-2.5 text-meta"
                      data-testid={`${testIdPrefix}-group-${group.id}`}
                    >
                      <span
                        aria-hidden="true"
                        className="flex size-7 flex-none items-center justify-center rounded-tile bg-ink-tint text-fg-muted"
                      >
                        {group.icon}
                      </span>
                      {/*
                        The name and its tag wrap as a pair: where the tag
                        would leave the name under its base width, the tag
                        moves to the line below and the name takes the pair's
                        whole width.
                      */}
                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 text-left">
                        <span className="min-w-min flex-1 basis-24 font-medium text-fg">
                          {group.name}
                        </span>
                        {group.verb === undefined ? null : (
                          <Chip tier={2} wrap>
                            {group.verb}
                          </Chip>
                        )}
                      </span>
                    </DisclosureTrigger>
                    <DisclosureContent>
                      <ul className="flex flex-col gap-1 pb-3 pl-10 text-fg-muted text-sub">
                        {group.scopes.map((row) => (
                          <li key={row.scope} data-testid={scopeTestId(row.scope)}>
                            {row.label}
                          </li>
                        ))}
                      </ul>
                    </DisclosureContent>
                  </div>
                </Disclosure>
              ))}
              {keepalive === null ? null : (
                <p
                  className="mt-2.5 text-fg-faint text-sub"
                  data-testid={scopeTestId(keepalive.scope)}
                >
                  {keepalive.text}
                </p>
              )}
            </div>
          </DisclosureContent>
        </Disclosure>
        <div className="mt-4 lg:mt-auto">
          <input type="hidden" name="oauth_query" value={grant} />
          {Object.entries(decisionFields ?? {}).map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))}
          <div
            className="flex flex-col gap-1.5 rounded-slot border border-border-soft px-3 py-2.5 text-fg-muted text-sub"
            data-testid={`${testIdPrefix}-trust`}
          >
            {trust.map((row) => (
              <p
                key={row.id}
                className="flex items-start gap-2 leading-normal"
                data-testid={`${testIdPrefix}-trust-${row.id}`}
              >
                <span aria-hidden="true" className="mt-1 flex-none text-fg-faint">
                  {row.icon}
                </span>
                <span
                  className="wrap-anywhere"
                  data-testid={`${testIdPrefix}-trust-${row.id}-text`}
                >
                  {row.text}
                </span>
              </p>
            ))}
            {approveLabel !== null ? <p>{t("oauthConsent.choice.reconnect")}</p> : null}
          </div>
          {/* The row wraps: two buttons that do not fit one line stack, deny above approve. */}
          <div className="mt-5 flex flex-wrap gap-2.5 lg:justify-end">
            <Button
              type="submit"
              name="_action"
              value="deny"
              variant="outline"
              busy={sending === "deny"}
              disabled={busy}
              className="flex-1 justify-center lg:max-w-36 lg:flex-none"
              data-testid={`${testIdPrefix}-deny`}
            >
              {denyLabel}
            </Button>
            {approveLabel === null ? null : (
              <Button
                type="submit"
                name="_action"
                value="accept"
                variant="solid"
                busy={sending === "accept"}
                disabled={busy}
                className="flex-1 justify-center lg:max-w-36 lg:flex-none"
                data-testid={`${testIdPrefix}-approve`}
              >
                {approveLabel}
              </Button>
            )}
          </div>
        </div>
      </Form>
    </Card>
  );
}
