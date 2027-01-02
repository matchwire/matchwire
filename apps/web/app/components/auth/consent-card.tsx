import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { Form, useNavigation } from "react-router";
import { CONSENT_ACT_FIELD } from "../../auth/consent-tier";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Chip } from "../ui/chip";
import { cn, FOCUS_RING } from "../ui/cn";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "../ui/dialog";
import { Switch } from "../ui/switch";

/**
 * The screen on which a person lets the AI they use into their account.
 *
 * It says three things and nothing else: which app and which account, what
 * the app will see, and what it will do in the person's place. Viewing comes
 * with every connection; acting is what the person adds, so that part carries
 * the one control of the screen, a switch before its name, and the approving
 * button names what it grants.
 *
 * The card is the same at every width: what a person is told before deciding
 * does not depend on the device. Every permission line is a reference, so it
 * opens over the card and leaves the decision where it is; it is the one part
 * long enough to need a wide screen, where it stands in two columns.
 *
 * Everything the screen draws arrives as data through props: the component
 * knows neither the realm nor the scope vocabulary, so the candidate, the
 * hiring team and the evaluator mount the same card.
 *
 * The texts that depend on the switch are both in the document, and CSS
 * shows the one that matches it (`:has(:checked)`). The card is therefore
 * right from its first paint and without a script.
 */

export interface ConsentScopeRowData {
  /** Raw scope string: the testid suffix (`:` becomes `_`) and the React key. */
  scope: string;
  label: string;
  /** An act in the person's place, left out when the person keeps to viewing. */
  act: boolean;
}

export interface ConsentGroupData {
  /** Stable group id (React key and testid suffix). */
  id: string;
  name: string;
  scopes: ConsentScopeRowData[];
}

export interface ConsentActData {
  id: string;
  text: string;
}

export interface ConsentCardProps {
  /** Prefix for the card's own testids (`oauth-consent` / `org-oauth-consent`). */
  testIdPrefix: string;
  title: string;
  /** The host an approval returns to, beside the title that names the app; null when none is known. */
  host: string | null;
  account: {
    name: string;
    realmChip: string;
    /** The address, or the acting staff member and their address; omitted when the name is the address. */
    detail?: string[];
  };
  /** One sentence under the two parties: the evaluator's narrowed request, or the refusal. */
  lead?: string;
  /** What the app views, or null when the request reads nothing. */
  views: { heading: string; text: string } | null;
  /** What the app does in the person's place, or null when the request acts on nothing. */
  acts: { heading: string; rows: ConsentActData[] } | null;
  /** The person may approve the views alone. */
  optional: boolean;
  /** Draw the switch off: the decision this screen answers left the acts out. */
  declined: boolean;
  /** The words that open every permission line, and the title of that list. */
  reveal: string;
  /**
   * What `views` and `acts` stand for, one step finer: each area viewed by
   * its name, and each act on a line of its own. A person opens it to ask
   * "which, exactly?", so it answers in the card's own words, a line each.
   */
  detail: { views: string[]; acts: ConsentActData[] };
  error: ReactNode | null;
  /** The signed authorize query the decision posts back (`oauth_query`). */
  grant: string;
  screen: string;
  /**
   * Further hidden fields the decision posts beside the grant, by name: what
   * the mounting route needs to know about the screen it drew. Not rendered.
   */
  decisionFields?: Readonly<Record<string, string>>;
  /** The approving button's label for each answer, or null when nothing can be granted. */
  approve: { full: string; read: string } | null;
  denyLabel: string;
  busy: boolean;
}

const SHOWN_WITH_ACTS = "hidden group-has-[[data-consent-act]:checked]/consent:inline";
const SHOWN_WITHOUT_ACTS = "group-has-[[data-consent-act]:checked]/consent:hidden";

/**
 * A list a person scans: a quiet mark finds the start of each item, a line
 * that wraps hangs under its own words, and two items stand further apart
 * than two lines of one.
 */
const LINES = "flex list-disc flex-col gap-1 ps-5 text-body leading-normal marker:text-fg-faint";

/** Two forms of one text; the switch decides which one shows. */
function Either({ optional, full, read }: { optional: boolean; full: string; read: string }) {
  if (!optional) return full;
  return (
    <>
      <span className={SHOWN_WITH_ACTS}>{full}</span>
      <span className={SHOWN_WITHOUT_ACTS}>{read}</span>
    </>
  );
}

export function ConsentCard({
  testIdPrefix,
  title,
  host,
  account,
  lead,
  views,
  acts,
  optional,
  declined,
  reveal,
  detail,
  error,
  grant,
  screen,
  decisionFields,
  approve,
  denyLabel,
  busy,
}: ConsentCardProps) {
  // Which of the two hands is being sent: only that one spins and keeps the
  // focus; the other is disabled beside it.
  const sending = useNavigation().formData?.get("_action");
  const actsId = useId();
  const actRowsId = useId();
  const switchId = useId();
  // The switch a person flipped before the script arrived keeps its position:
  // the browser's own state is read once and owned from then on.
  const actSwitch = useRef<HTMLInputElement>(null);
  const [acting, setActing] = useState(!declined);
  useLayoutEffect(() => {
    if (actSwitch.current) setActing(actSwitch.current.checked);
  }, []);
  // The list holds what the approving button grants: with the switch off, the views alone.
  const listed = [
    {
      id: "views",
      heading: views?.heading,
      rows: views === null ? [] : detail.views.map((text) => ({ id: text, text })),
    },
    {
      id: "acts",
      heading: acts?.heading,
      rows: acts === null || (optional && !acting) ? [] : detail.acts,
    },
  ].filter((part) => part.rows.length > 0);

  return (
    <Card padding="lg" className="w-full" data-testid={`${testIdPrefix}-card`}>
      <Form method="post" className="group/consent">
        <input type="hidden" name="screen" value={screen} />
        <input type="hidden" name="oauth_query" value={grant} />
        {Object.entries(decisionFields ?? {}).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        <h1 className="wrap-anywhere font-bold text-fg text-section">
          {title}
          {host === null ? null : (
            <span
              className="ms-2.5 font-normal text-fg-muted text-meta"
              data-testid={`${testIdPrefix}-host`}
            >
              {host}
            </span>
          )}
        </h1>
        <div className="mt-2 text-body text-fg" data-testid={`${testIdPrefix}-account`}>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="wrap-anywhere font-medium">{account.name}</span>
            <Chip tier={1}>{account.realmChip}</Chip>
          </span>
          {account.detail === undefined ? null : (
            <span className="block text-fg-muted text-meta">
              {account.detail.map((part, index) => (
                // Each fact wraps as a whole: an address never breaks in its middle.
                <span key={part} className="wrap-anywhere inline-block">
                  {index === 0 ? part : `\u00a0· ${part}`}
                </span>
              ))}
            </span>
          )}
        </div>
        {lead === undefined ? null : (
          <p className="mt-3 text-body text-fg-muted" data-testid={`${testIdPrefix}-lead`}>
            {lead}
          </p>
        )}
        <hr className="my-3 border-border-soft" />
        {error !== null ? (
          <div className="mb-3">
            <Banner variant="error">{error}</Banner>
          </div>
        ) : null}
        {views === null ? null : (
          <div className="flex gap-3 text-body" data-testid={`${testIdPrefix}-views`}>
            <h2 className="shrink-0 font-semibold text-fg">{views.heading}</h2>
            <p className="text-fg">{views.text}</p>
          </div>
        )}
        {acts === null ? null : (
          <section className="mt-2" data-testid={`${testIdPrefix}-acts`}>
            {/*
              The switch stands before its name, as it does where a person
              adds a phone number: the control and the words that say what it
              turns on are read together, from the side where reading starts.
              On a coarse pointer the switch's target is larger than its track;
              the row gives the difference back on three sides, so the track
              stays on the card's left line and the rows keep their distance.
            */}
            <div className="flex items-center gap-2.5 pointer-coarse:-my-2 pointer-coarse:-ms-1">
              {optional ? (
                <Switch
                  ref={actSwitch}
                  id={switchId}
                  name={CONSENT_ACT_FIELD}
                  data-consent-act=""
                  checked={acting}
                  onCheckedChange={setActing}
                  aria-labelledby={actsId}
                  aria-describedby={actRowsId}
                  data-testid={`${testIdPrefix}-act`}
                />
              ) : null}
              <h2 id={actsId} className="font-semibold text-body text-fg">
                {optional ? (
                  <label htmlFor={switchId} className="cursor-pointer">
                    {acts.heading}
                  </label>
                ) : (
                  acts.heading
                )}
              </h2>
            </div>
            <ul
              id={actRowsId}
              className={cn(
                LINES,
                "mt-1",
                optional
                  ? "text-fg-faint group-has-[[data-consent-act]:checked]/consent:text-fg"
                  : "text-fg",
              )}
            >
              {acts.rows.map((row) => (
                <li key={row.id} data-testid={`${testIdPrefix}-act-${row.id}`}>
                  {row.text}
                </li>
              ))}
            </ul>
          </section>
        )}
        {/* The row wraps: two buttons that do not fit one line stack, deny above approve. */}
        <div className="mt-4 flex flex-wrap gap-2.5">
          <Button
            type="submit"
            name="_action"
            value="deny"
            variant="outline"
            busy={sending === "deny"}
            disabled={busy}
            className="grow justify-center"
            data-testid={`${testIdPrefix}-deny`}
          >
            {denyLabel}
          </Button>
          {approve === null ? null : (
            <Button
              type="submit"
              name="_action"
              value="accept"
              variant="solid"
              busy={sending === "accept"}
              disabled={busy}
              className="grow-3 basis-40 justify-center"
              data-testid={`${testIdPrefix}-approve`}
            >
              <span>
                <Either optional={optional} full={approve.full} read={approve.read} />
              </span>
            </Button>
          )}
        </div>
        {approve === null || listed.length === 0 ? null : (
          <Dialog>
            <p className="mt-3 text-meta">
              <DialogTrigger asChild>
                <button
                  type="button"
                  className={cn(
                    "cursor-pointer border-0 bg-transparent p-0 text-fg-muted text-meta underline underline-offset-2",
                    FOCUS_RING,
                  )}
                  data-testid={`${testIdPrefix}-scopes-toggle`}
                >
                  {reveal}
                </button>
              </DialogTrigger>
            </p>
            <DialogContent
              aria-describedby={undefined}
              className={listed.length > 1 ? "sm:max-w-2xl" : undefined}
            >
              <DialogTitle>{reveal}</DialogTitle>
              <div
                className={cn(
                  "mt-4 flex flex-col gap-5",
                  listed.length > 1 && "sm:grid sm:grid-cols-2 sm:items-start sm:gap-x-10",
                )}
                data-testid={`${testIdPrefix}-scopes`}
              >
                {listed.map((part) => (
                  <section key={part.id} data-testid={`${testIdPrefix}-scopes-${part.id}`}>
                    <h2 className="font-semibold text-body text-fg">{part.heading}</h2>
                    <ul className={cn(LINES, "mt-1.5 text-fg")}>
                      {part.rows.map((row) => (
                        <li key={row.id}>{row.text}</li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            </DialogContent>
          </Dialog>
        )}
      </Form>
    </Card>
  );
}
