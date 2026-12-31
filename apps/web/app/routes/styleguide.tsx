import { styleguideSectionsPoint } from "@matchwire/edition";
import {
  type CandidacyState,
  type DesiredOfficeFrequency,
  type DesiredSalaryRow,
  occupationSearchResultSchema,
} from "@matchwire/schema";
import { type ReactNode, useEffect, useState } from "react";
import type { TFunction } from "i18next";
import type { MetaFunction } from "react-router";
import {
  candidacyStateSchema,
  normalizeOccupationQuery,
  suggestOnDemandCurrencies,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { candidacyStateLabels } from "../components/candidacy-labels";
import { FragmentPoint } from "../components/fragment-point";
import { parseThemeCookie } from "../theme";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardHeader, CardMeta, CardTitle } from "../components/ui/card";
import { Checkbox, Radio, RadioGroup } from "../components/ui/checkbox";
import { Chip } from "../components/ui/chip";
import { cn } from "../components/ui/cn";
import { Confirm } from "../components/ui/confirm";
import { ConfirmPopover } from "../components/ui/confirm-popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../components/ui/disclosure";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { EmptyState } from "../components/ui/empty-state";
import { Field } from "../components/ui/field";
import { FilterPill } from "../components/ui/filter-pill";
import { FunnelStrip } from "../components/ui/funnel-strip";
import { Spinner } from "../components/ui/icons";
import { Input, Textarea } from "../components/ui/input";
import { LiveCountPill } from "../components/ui/live-count-pill";
import { MaskedField } from "../components/ui/masked-field";
import { Meter } from "../components/ui/meter";
import { OccupationCombobox, type OccupationSelection } from "../components/ui/occupation-combobox";
import { TermCombobox } from "../components/ui/term-combobox";
import { OfficeFrequencyRange } from "../components/ui/office-frequency-range";
import { PageHeader } from "../components/ui/page-header";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "../components/ui/popover";
import { SalaryRows } from "../components/ui/salary-rows";
import { Select } from "../components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "../components/ui/sheet";
import {
  SlideOver,
  SlideOverContent,
  SlideOverDescription,
  SlideOverHeader,
  SlideOverTitle,
  SlideOverTrigger,
} from "../components/ui/slide-over";
import { StateChip, type StateChipTone } from "../components/ui/state-chip";
import { StatCard } from "../components/ui/stat-card";
import {
  BulkActionBar,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  useRowSelection,
} from "../components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { useToast } from "../components/ui/toast";
import { VerificationBadge } from "../components/ui/verification-badge";
import type { ClaimTrustBadge } from "../verification.server";

/**
 * The styleguide renders every primitive and variant on one page for visual
 * regression and human review. It has no loader or database access; all demo data
 * is fictional and contains no PII.
 *
 * Amber tokens appear only through primitive props so the design check can keep
 * direct token usage out of this page.
 */

export const meta: MetaFunction = () => [{ name: "robots", content: "noindex" }];

/** Color tokens excluding amber, which is demonstrated through primitives. */
const colorTokens = (t: TFunction<"styleguide">) =>
  [
    { token: "bg", swatch: "bg-bg", note: t("styleguide:color.background") },
    { token: "fg", swatch: "bg-fg", note: t("styleguide:color.foreground") },
    { token: "fg-muted", swatch: "bg-fg-muted", note: t("styleguide:color.muted") },
    { token: "fg-faint", swatch: "bg-fg-faint", note: t("styleguide:color.faint") },
    { token: "surface", swatch: "bg-surface", note: t("styleguide:color.surface") },
    { token: "surface-2", swatch: "bg-surface-2", note: t("styleguide:color.second") },
    { token: "border", swatch: "bg-border", note: t("styleguide:color.border") },
    { token: "border-soft", swatch: "bg-border-soft", note: t("styleguide:color.soft") },
    { token: "wire", swatch: "bg-wire", note: t("styleguide:color.wire") },
    { token: "wire-text", swatch: "bg-wire-text", note: t("styleguide:color.link") },
    { token: "wire-solid", swatch: "bg-wire-solid", note: t("styleguide:color.solid") },
    { token: "wire-on-solid", swatch: "bg-wire-on-solid", note: t("styleguide:color.onSolid") },
    { token: "wire-tint", swatch: "bg-wire-tint", note: t("styleguide:color.tint") },
    {
      token: "wire-tint-strong",
      swatch: "bg-wire-tint-strong",
      note: t("styleguide:color.strong"),
    },
    { token: "ink-tint", swatch: "bg-ink-tint", note: t("styleguide:color.ink") },
    { token: "error-text", swatch: "bg-error-text", note: t("styleguide:color.errorText") },
    { token: "error-tint", swatch: "bg-error-tint", note: t("styleguide:color.errorTint") },
    { token: "success-text", swatch: "bg-success-text", note: t("styleguide:color.successText") },
    { token: "success-tint", swatch: "bg-success-tint", note: t("styleguide:color.successTint") },
    { token: "star", swatch: "bg-star", note: t("styleguide:color.star") },
    { token: "past-wash", swatch: "bg-past-wash", note: t("styleguide:color.past") },
  ] as const;

/** §10 — the eight steps; no other sizes exist. */
const typeSteps = (t: TFunction<"styleguide">) =>
  [
    { step: "legend", className: "text-legend", px: "11px", note: t("styleguide:type.legend") },
    { step: "sub", className: "text-sub", px: "12.5px", note: t("styleguide:type.sub") },
    { step: "meta", className: "text-meta", px: "13.5px", note: t("styleguide:type.meta") },
    { step: "body", className: "text-body", px: "15px", note: t("styleguide:type.body") },
    {
      step: "title",
      className: "text-title",
      px: "16.5px",
      note: t("styleguide:type.title"),
    },
    {
      step: "section",
      className: "text-section",
      px: "19px",
      note: t("styleguide:type.section"),
    },
    { step: "page", className: "text-page font-bold", px: "22px", note: t("styleguide:type.page") },
    { step: "stat", className: "text-stat", px: "26px", note: t("styleguide:type.stat") },
  ] as const;

const SECTIONS = [
  { id: "tokens", title: (t: TFunction<"styleguide">) => t("styleguide:color.heading") },
  { id: "type-scale", title: (t: TFunction<"styleguide">) => t("styleguide:type.heading") },
  { id: "button", title: "Button" },
  { id: "field", title: "Field" },
  { id: "input", title: "Input / Textarea" },
  { id: "select", title: "Select" },
  { id: "checkbox", title: "Checkbox / Radio" },
  { id: "card", title: "Card" },
  { id: "chip", title: "Chip" },
  { id: "term-combobox", title: "TermCombobox" },
  { id: "occupation-combobox", title: "OccupationCombobox" },
  { id: "office-frequency-range", title: "OfficeFrequencyRange" },
  { id: "salary-rows", title: "SalaryRows" },
  { id: "filter-pill", title: "FilterPill" },
  { id: "state-chip", title: "StateChip" },
  { id: "verification-badge", title: "VerificationBadge" },
  { id: "stat-card", title: "StatCard" },
  { id: "meter", title: "Meter" },
  { id: "masked-field", title: "MaskedField" },
  { id: "empty-state", title: "EmptyState" },
  { id: "live-count-pill", title: "LiveCountPill" },
  { id: "table", title: "Table" },
  { id: "tabs", title: "Tabs" },
  { id: "pagination", title: "Pagination" },
  { id: "dialog", title: "Dialog" },
  { id: "toast", title: "Toast" },
  { id: "banner", title: "Banner" },
  { id: "funnel-strip", title: "FunnelStrip" },
  { id: "page-header", title: "PageHeader" },
  { id: "dropdown-menu", title: "DropdownMenu" },
  { id: "sheet", title: "Sheet" },
  { id: "slide-over", title: "SlideOver" },
  { id: "popover", title: "Popover" },
  { id: "disclosure", title: "Disclosure" },
  { id: "confirm", title: "Confirm" },
  { id: "confirm-popover", title: "ConfirmPopover" },
  { id: "busy", title: (t: TFunction<"styleguide">) => t("styleguide:busy.heading") },
] as const;

/** Fictional, PII-free rows for table selection states. */
const demoRows = (t: TFunction<"styleguide">) =>
  [
    {
      id: "c1",
      name: t("styleguide:table.minato"),
      role: t("styleguide:table.backend"),
      state: "interviewing",
    },
    { id: "c2", name: t("styleguide:table.tsumugi"), role: "SRE", state: "screening_passed" },
    {
      id: "c3",
      name: t("styleguide:table.riku"),
      role: t("styleguide:table.backend"),
      state: "offered",
    },
    { id: "c4", name: null, role: t("styleguide:table.data"), state: "applied" },
  ] as const;

/** Fictional funnel counts with labels supplied by the active locale. */
const demoFunnel = (labels: Record<CandidacyState, string>) =>
  [
    { key: "applied", label: labels.applied, count: 12 },
    { key: "screening_passed", label: labels.screening_passed, count: 8 },
    { key: "interviewing", label: labels.interviewing, count: 5 },
    { key: "offered", label: labels.offered, count: 2 },
    { key: "accepted", label: labels.accepted, count: 1, decision: true },
  ] as const;

const CANDIDACY_STATES: readonly CandidacyState[] = candidacyStateSchema.options;

const genericTones = (t: TFunction<"styleguide">): { tone: StateChipTone; label: string }[] => [
  { tone: "progress", label: t("styleguide:state.progress") },
  { tone: "active", label: t("styleguide:state.active") },
  { tone: "record", label: t("styleguide:state.record") },
  { tone: "closed", label: t("styleguide:state.closed") },
];

const VERIFICATION_BADGES: { key: string; badge: ClaimTrustBadge }[] = [
  {
    key: "verified",
    badge: {
      label: "verified",
      method: "issuer_authoritative",
      verifiedAt: "2026-07-01T09:00:00.000Z",
    },
  },
  { key: "disputed", badge: { label: "disputed" } },
  { key: "expired", badge: { label: "expired" } },
  { key: "self_reported", badge: { label: "self_reported" } },
];

const INITIAL_FILTERS = ["location", "role", "employment"] as const;

const themes = (t: TFunction<"styleguide">) =>
  [
    { value: "auto", label: t("styleguide:theme.auto") },
    { value: "light", label: t("styleguide:theme.light") },
    { value: "dark", label: t("styleguide:theme.dark") },
  ] as const;
type Theme = ReturnType<typeof themes>[number]["value"];

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={`sg-${id}`} data-testid={`sg-${id}`} className="mt-12">
      <h2 className="m-0 border-border-soft border-b pb-2 font-semibold text-fg text-section">
        {title}
      </h2>
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

/** One labeled demo row arranged for horizontal scanning. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="m-0 mb-1.5 text-fg-faint text-sub">{label}</p>
      <div className="flex flex-wrap items-center gap-3">{children}</div>
    </div>
  );
}

export default function Styleguide() {
  const { t } = useTranslation("styleguide");
  const filterLabels = {
    location: t("styleguide:filter.location"),
    role: t("styleguide:filter.role"),
    employment: t("styleguide:filter.employment"),
  };
  // Use the pipeline catalog so the demo reflects the product vocabulary.
  const CANDIDACY_STATE_LABELS = candidacyStateLabels(useTranslation("pipeline").t);
  const DEMO_FUNNEL = demoFunnel(CANDIDACY_STATE_LABELS);
  const [theme, setTheme] = useState<Theme>("auto");
  const [filters, setFilters] =
    useState<readonly (typeof INITIAL_FILTERS)[number][]>(INITIAL_FILTERS);
  const [livePillVisible, setLivePillVisible] = useState(false);
  const [page, setPage] = useState(1);
  // Single-value TermCombobox demo: the input itself is the value.
  const [termValue, setTermValue] = useState("");
  // One selected occupation so the chip and its remove control are visible
  // to visual and SSR tests (a demo number, not a vocabulary row).
  const [occupations, setOccupations] = useState<OccupationSelection[]>([
    { id: "00000000-0000-4000-8000-00000000d001", name: t("styleguide:occupation.selected") },
  ]);
  // Use a multi-step range so its fill is visible to visual and SSR tests.
  const [officeFrequency, setOfficeFrequency] = useState<DesiredOfficeFrequency>({
    min: "office_monthly",
    max: "office_3_4_days",
  });
  // The add-flow grammar the privacy sections use: buttons stay disabled
  // until the combobox holds a selection.
  // Japan and the United States derive JPY/USD rows, while the fixture's
  // breakdown leaves only EUR as the on-demand suggestion. Empty initial
  // values keep the state-dependent guidance visible.
  const salaryDemoLocations = ["JP", "US"] as const;
  const salaryDemoBreakdown = [
    { currency: "JPY", count: 17 },
    { currency: "USD", count: 2 },
    { currency: "EUR", count: 3 },
  ];
  const [salaryRows, setSalaryRows] = useState<DesiredSalaryRow[]>([]);
  // The collapsed counterpart: one derived currency (single-country steady
  // state) hides the per-currency frame, code, and applies-to note while the
  // inputs stay identical. The section shows both states side by side.
  const salarySingleLocations = ["JP"] as const;
  const [salaryRowsSingle, setSalaryRowsSingle] = useState<DesiredSalaryRow[]>([]);
  const rows = demoRows(t);
  const selection = useRowSelection(rows.map((row) => row.id));
  // Armed at first paint so the VRT shot carries both Confirm states; still
  // fully interactive (cancel disarms, the idle trigger re-arms).
  const [dangerArmed, setDangerArmed] = useState(true);
  const { toast } = useToast();
  // Hydration beacon for the e2e: interactions are meaningless before React
  // attaches handlers, so the tests wait for data-hydrated first.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  // Radix portal surfaces (Dialog, Sheet, DropdownMenu…) mount on
  // document.body, outside sg-root, so pinning must also stamp the document
  // root. Cleanup restores the visitor's stored shell preference — the same
  // `mw_theme` cookie the root loader bakes into SSR — instead of clearing
  // outright.
  useEffect(() => {
    if (theme === "auto") return;
    document.documentElement.dataset.theme = theme;
    return () => {
      const pinned = parseThemeCookie(document.cookie);
      if (pinned !== null) {
        document.documentElement.dataset.theme = pinned;
      } else {
        delete document.documentElement.dataset.theme;
      }
    };
  }, [theme]);
  return (
    <div
      data-testid="sg-root"
      data-theme={theme === "auto" ? undefined : theme}
      data-hydrated={hydrated ? "true" : undefined}
      className="min-h-screen bg-bg text-fg"
    >
      <title>{t("styleguide:page.metaTitle")}</title>
      <main className="mx-auto max-w-4xl px-6 py-10">
        <header className="flex flex-wrap items-baseline justify-between gap-4">
          <div>
            <h1 className="m-0 font-bold text-fg text-page">{t("styleguide:page.heading")}</h1>
            <p className="m-0 mt-1 text-fg-muted text-sub">{t("styleguide:page.intro")}</p>
          </div>
          <fieldset
            className="m-0 flex gap-1.5 border-0 p-0"
            aria-label={t("styleguide:theme.switch")}
          >
            {themes(t).map((entry) => (
              <Button
                key={entry.value}
                size="sm"
                variant={theme === entry.value ? "solid" : "outline"}
                aria-pressed={theme === entry.value}
                data-testid={`sg-theme-${entry.value}`}
                onClick={() => setTheme(entry.value)}
              >
                {entry.label}
              </Button>
            ))}
          </fieldset>
        </header>

        <nav
          aria-label={t("styleguide:page.contents")}
          className="mt-6 flex flex-wrap gap-x-4 gap-y-1 text-meta"
        >
          {SECTIONS.map((section) => (
            <a
              key={section.id}
              href={`#sg-${section.id}`}
              className="text-wire-text hover:underline"
            >
              {typeof section.title === "string" ? section.title : section.title(t)}
            </a>
          ))}
        </nav>

        <Section id="tokens" title={t("styleguide:color.heading")}>
          <ul className="m-0 grid list-none grid-cols-2 gap-3 p-0 sm:grid-cols-3">
            {colorTokens(t).map((entry) => (
              <li key={entry.token} className="flex items-center gap-3">
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-block size-8 shrink-0 rounded-input border border-border",
                    entry.swatch,
                  )}
                />
                <span className="flex min-w-0 flex-col">
                  <code className="text-fg text-meta">{entry.token}</code>
                  <span className="text-fg-faint text-sub">{entry.note}</span>
                </span>
              </li>
            ))}
          </ul>
          <p className="m-0 text-fg-muted text-sub">{t("styleguide:color.amber")}</p>
        </Section>

        <Section id="type-scale" title={t("styleguide:type.heading")}>
          <p className="m-0 text-fg-muted text-sub">{t("styleguide:type.specimen")}</p>
          <div className="flex flex-col gap-2">
            {typeSteps(t).map((entry) => (
              <p key={entry.step} className={cn("m-0 text-fg", entry.className)}>
                {entry.px} {entry.note} — <span lang="ja">墨紺の見本行</span>
              </p>
            ))}
          </div>
        </Section>

        <Section id="button" title="Button">
          <Row label={t("styleguide:button.variant")}>
            <Button variant="solid">{t("styleguide:action.save")}</Button>
            <Button>{t("styleguide:action.cancel")}</Button>
            <Button variant="ghost">{t("styleguide:action.close")}</Button>
            <Button variant="danger">{t("styleguide:action.delete")}</Button>
          </Row>
          <Row label={t("styleguide:button.intent")}>
            <Button intent="human-decision">{t("styleguide:action.decide")}</Button>
            <Button intent="human-decision" size="sm">
              {t("styleguide:action.decide")}
            </Button>
          </Row>
          <Row label="size=sm">
            <Button variant="solid" size="sm">
              {t("styleguide:action.save")}
            </Button>
            <Button size="sm">{t("styleguide:action.cancel")}</Button>
          </Row>
          <Row label="disabled">
            <Button variant="solid" disabled>
              {t("styleguide:action.save")}
            </Button>
            <Button disabled>{t("styleguide:action.cancel")}</Button>
            <Button variant="ghost" disabled>
              {t("styleguide:action.close")}
            </Button>
            <Button variant="danger" disabled>
              {t("styleguide:action.delete")}
            </Button>
          </Row>
        </Section>

        <Section id="field" title="Field">
          <div className="grid max-w-2xl gap-4">
            <Field label={t("styleguide:field.title")} required hint={t("styleguide:field.hint")}>
              <Input defaultValue={t("styleguide:job.title")} />
            </Field>
            <Field label={t("styleguide:field.salary")} error={t("styleguide:field.error")}>
              <Input invalid defaultValue={t("styleguide:field.invalid")} />
            </Field>
          </div>
        </Section>

        <Section id="input" title="Input / Textarea">
          <div className="grid max-w-2xl gap-4">
            <Row label={t("styleguide:input.standard")}>
              <Input placeholder={t("styleguide:input.search")} />
            </Row>
            <Row label="disabled">
              <Input disabled defaultValue={t("styleguide:input.disabled")} />
            </Row>
            <Row label="Textarea">
              <Textarea defaultValue={t("styleguide:input.draft")} />
            </Row>
          </div>
        </Section>

        <Section id="select" title="Select">
          <div className="grid max-w-2xl gap-4">
            <Field label={t("styleguide:select.stage")}>
              <Select defaultValue="interviewing">
                <option value="applied">{CANDIDACY_STATE_LABELS.applied}</option>
                <option value="screening_passed">{CANDIDACY_STATE_LABELS.screening_passed}</option>
                <option value="interviewing">{CANDIDACY_STATE_LABELS.interviewing}</option>
                <option value="offered">{CANDIDACY_STATE_LABELS.offered}</option>
                <option value="accepted">{CANDIDACY_STATE_LABELS.accepted}</option>
              </Select>
            </Field>
            <Field label={t("styleguide:select.order")} error={t("styleguide:select.error")}>
              <Select invalid defaultValue="">
                <option value="">{t("styleguide:select.none")}</option>
                <option value="recent">{t("styleguide:select.recent")}</option>
              </Select>
            </Field>
            <Field label={t("styleguide:select.currency")}>
              <div className="w-48">
                <Select variant="compact" defaultValue="JPY">
                  <option value="JPY">{t("styleguide:select.yen")}</option>
                  <option value="USD">{t("styleguide:select.dollar")}</option>
                </Select>
              </div>
            </Field>
          </div>
        </Section>

        <Section id="checkbox" title="Checkbox / Radio">
          <Row label="Checkbox">
            <Checkbox defaultChecked>{t("styleguide:choice.chat")}</Checkbox>
            <Checkbox>{t("styleguide:choice.weekly")}</Checkbox>
            <Checkbox disabled>{t("styleguide:choice.admin")}</Checkbox>
          </Row>
          <RadioGroup label={t("styleguide:choice.visibility")}>
            <Radio name="sg-scope" value="all" defaultChecked>
              {t("styleguide:choice.organization")}
            </Radio>
            <Radio name="sg-scope" value="members">
              {t("styleguide:choice.team")}
            </Radio>
          </RadioGroup>
        </Section>

        <Section id="card" title="Card">
          <div className="grid gap-4 sm:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle as="h3">{t("styleguide:job.title")}</CardTitle>
                <CardMeta>J-102</CardMeta>
              </CardHeader>
              <p className="m-0 text-body text-fg-muted">{t("styleguide:card.medium")}</p>
            </Card>
            <Card padding="lg">
              <CardHeader>
                <CardTitle as="h3">{t("styleguide:card.candidate")}</CardTitle>
                <CardMeta>{t("styleguide:card.updated")}</CardMeta>
              </CardHeader>
              <p className="m-0 text-body text-fg-muted">{t("styleguide:card.large")}</p>
            </Card>
          </div>
        </Section>

        <Section id="chip" title="Chip">
          <Row label={t("styleguide:chip.primary")}>
            <Chip tier={1}>{t("styleguide:chip.intent")}</Chip>
            <Chip tier={1} wrap>
              {t("styleguide:chip.salary")}
            </Chip>
          </Row>
          <Row label={t("styleguide:chip.secondary")}>
            <Chip tier={2}>TypeScript</Chip>
            <Chip tier={2}>PostgreSQL</Chip>
            <Chip tier={2}>{t("styleguide:chip.management")}</Chip>
          </Row>
          <Row label={t("styleguide:chip.quiet")}>
            <Chip tier="quiet">{t("styleguide:chip.remote")}</Chip>
            <Chip tier="quiet">{t("styleguide:chip.missing")}</Chip>
          </Row>
          <Row label={t("styleguide:chip.confirmed")}>
            <Chip tier="confirmed">{t("styleguide:chip.applied")}</Chip>
            <Chip tier="confirmed">{t("styleguide:chip.verified")}</Chip>
          </Row>
        </Section>

        <Section id="term-combobox" title="TermCombobox">
          <Row label={t("styleguide:term.single")}>
            <div className="w-72 max-w-full">
              <TermCombobox
                mode="single"
                value={termValue}
                onValueChange={setTermValue}
                searchPath="/api/occupations"
                parseHits={(data) => {
                  const parsed = occupationSearchResultSchema.safeParse(data);
                  return parsed.success
                    ? parsed.data.hits.map((hit) => ({
                        id: hit.id,
                        label: hit.name,
                        matchTexts: [hit.name],
                        exact: hit.exact,
                      }))
                    : [];
                }}
                normalizeTerm={normalizeOccupationQuery}
                onPick={(hit) => setTermValue(hit.label)}
                placeholder={t("styleguide:term.search")}
                ariaLabel={t("styleguide:term.search")}
                data-testid="sg-term-combobox"
              />
            </div>
          </Row>
        </Section>

        <Section id="occupation-combobox" title="OccupationCombobox">
          <Row label={t("styleguide:occupation.options")}>
            <div className="w-full">
              <OccupationCombobox
                value={occupations}
                onChange={setOccupations}
                data-testid="sg-occ-combobox"
              />
            </div>
          </Row>
        </Section>

        <Section id="office-frequency-range" title="OfficeFrequencyRange">
          <Row label={t("styleguide:office.range")}>
            <div className="w-full">
              <OfficeFrequencyRange
                value={officeFrequency}
                onChange={setOfficeFrequency}
                data-testid="sg-office-frequency"
              />
            </div>
          </Row>
        </Section>

        <Section id="salary-rows" title="SalaryRows">
          <Row label={t("styleguide:salary.rows")}>
            <div className="w-full">
              <SalaryRows
                value={salaryRows}
                onChange={setSalaryRows}
                locations={salaryDemoLocations}
                suggestions={suggestOnDemandCurrencies(
                  salaryDemoLocations,
                  salaryRows,
                  salaryDemoBreakdown,
                )}
                data-testid="sg-salary-rows-input"
              />
            </div>
          </Row>
          <Row label={t("styleguide:salary.single")}>
            <div className="w-full">
              <SalaryRows
                value={salaryRowsSingle}
                onChange={setSalaryRowsSingle}
                locations={salarySingleLocations}
                data-testid="sg-salary-rows-single"
              />
            </div>
          </Row>
        </Section>

        <Section id="filter-pill" title="FilterPill">
          <Row label={t("styleguide:filter.active")}>
            {filters.map((filter) => (
              <FilterPill
                key={filter}
                onRemove={() => setFilters(filters.filter((f) => f !== filter))}
              >
                {filterLabels[filter]}
              </FilterPill>
            ))}
            {filters.length === 0 ? (
              <span className="text-fg-faint text-sub">{t("styleguide:filter.empty")}</span>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setFilters(INITIAL_FILTERS)}
              disabled={filters.length === INITIAL_FILTERS.length}
            >
              {t("styleguide:filter.reset")}
            </Button>
          </Row>
          <Row label={t("styleguide:filter.fixed")}>
            <FilterPill>{t("styleguide:filter.keyword")}</FilterPill>
          </Row>
        </Section>

        <Section id="state-chip" title="StateChip">
          <Row label={t("styleguide:state.candidacy")}>
            {CANDIDACY_STATES.map((state) => (
              <StateChip key={state} state={state} />
            ))}
          </Row>
          <Row label={t("styleguide:state.generic")}>
            {genericTones(t).map((entry) => (
              <StateChip key={entry.tone} tone={entry.tone}>
                {entry.label}
              </StateChip>
            ))}
          </Row>
        </Section>

        <Section id="verification-badge" title="VerificationBadge">
          <Row label={t("styleguide:verification.status")}>
            {VERIFICATION_BADGES.map((entry) => (
              <VerificationBadge key={entry.key} badge={entry.badge} />
            ))}
          </Row>
        </Section>

        <Section id="stat-card" title="StatCard">
          <div className="grid gap-4 sm:grid-cols-3">
            <StatCard
              label={t("styleguide:stat.views")}
              value={12}
              sub={t("styleguide:stat.change")}
            />
            <StatCard label={t("styleguide:stat.unread")} value={3} />
            <StatCard
              label={CANDIDACY_STATE_LABELS.accepted}
              value={1}
              sub={t("styleguide:stat.funnel")}
            />
          </div>
        </Section>

        <Section id="meter" title="Meter">
          <div className="grid max-w-md gap-3">
            <Row label="value=0">
              <Meter value={0} label={t("styleguide:meter.progress", { value: 0 })} />
            </Row>
            <Row label="value=35">
              <Meter value={35} label={t("styleguide:meter.progress", { value: 35 })} />
            </Row>
            <Row label="value=100">
              <Meter value={100} label={t("styleguide:meter.progress", { value: 100 })} />
            </Row>
            <Row label={t("styleguide:meter.range")}>
              <Meter value={120} label={t("styleguide:meter.clamp")} />
            </Row>
          </div>
        </Section>

        <Section id="masked-field" title="MaskedField">
          <Row label={t("styleguide:mask.name")}>
            <MaskedField kind="name" reason={t("styleguide:mask.identity")} />
          </Row>
          <Row label="kind=value">
            <MaskedField kind="value" reason={t("styleguide:mask.salary")} />
          </Row>
        </Section>

        <Section id="empty-state" title="EmptyState">
          <EmptyState
            title={t("styleguide:empty.search")}
            description={t("styleguide:empty.hint")}
            action={<Button variant="solid">{t("styleguide:empty.create")}</Button>}
          />
          <Row label={t("styleguide:empty.visual")}>
            <div className="w-full">
              <EmptyState
                visual={
                  <span className="grid size-12 place-items-center rounded-full bg-ink-tint">
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                      className="size-6 text-wire"
                    >
                      <path d="M4 4h16v10H4z" />
                      <path d="M4 14l4-4 3 3 5-5 4 4" />
                    </svg>
                  </span>
                }
                title={t("styleguide:empty.data")}
                description={t("styleguide:empty.description")}
                action={<Button variant="solid">{t("styleguide:empty.first")}</Button>}
              />
            </div>
          </Row>
          <Row label="frame={false}">
            <Card className="w-full">
              <CardTitle>{t("styleguide:empty.framelessCard")}</CardTitle>
              <EmptyState
                frame={false}
                title={t("styleguide:empty.framelessTitle")}
                description={t("styleguide:empty.framelessDescription")}
                // empty-action-none: a styleguide example that shows only the frameless shape
                action={null}
              />
            </Card>
          </Row>
        </Section>

        <Section id="live-count-pill" title="LiveCountPill">
          <Row label={t("styleguide:live.note")}>
            <Checkbox
              checked={livePillVisible}
              onChange={(event) => setLivePillVisible(event.target.checked)}
              data-testid="sg-live-count-toggle"
            >
              {t("styleguide:live.toggle")}
            </Checkbox>
          </Row>
          <LiveCountPill count={128} visible={livePillVisible}>
            {t("styleguide:live.unit")}
          </LiveCountPill>
        </Section>

        <Section id="table" title="Table">
          <BulkActionBar count={selection.count} onClear={selection.clear}>
            <Button size="sm">{t("styleguide:table.add")}</Button>
            <Button size="sm">{t("styleguide:table.propose")}</Button>
          </BulkActionBar>
          <Table>
            <TableHead>
              <TableRow>
                <TableHeaderCell className="w-10">
                  <Checkbox
                    aria-label={selection.selectAllLabel}
                    checked={selection.allSelected}
                    onChange={selection.toggleAll}
                    data-testid="sg-table-select-all"
                  />
                </TableHeaderCell>
                <TableHeaderCell>{t("styleguide:table.candidate")}</TableHeaderCell>
                <TableHeaderCell>{t("styleguide:table.role")}</TableHeaderCell>
                <TableHeaderCell>{t("styleguide:table.state")}</TableHeaderCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id} selected={selection.isSelected(row.id)}>
                  <TableCell>
                    <Checkbox
                      aria-label={selection.selectRowLabel}
                      checked={selection.isSelected(row.id)}
                      onChange={() => selection.toggle(row.id)}
                      data-testid={`sg-table-select-${row.id}`}
                    />
                  </TableCell>
                  <TableCell>
                    {row.name ?? <MaskedField kind="name" reason={t("styleguide:table.hidden")} />}
                  </TableCell>
                  <TableCell className="text-fg-muted">{row.role}</TableCell>
                  <TableCell>
                    <StateChip state={row.state} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>

        <Section id="tabs" title="Tabs">
          <Tabs defaultValue="interviewing">
            <TabsList>
              <TabsTrigger value="applied" count={12} data-testid="sg-tab-applied">
                {CANDIDACY_STATE_LABELS.applied}
              </TabsTrigger>
              <TabsTrigger value="interviewing" count={5} data-testid="sg-tab-interviewing">
                {CANDIDACY_STATE_LABELS.interviewing}
              </TabsTrigger>
              <TabsTrigger value="accepted" count={1} data-testid="sg-tab-accepted">
                {CANDIDACY_STATE_LABELS.accepted}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="applied" data-testid="sg-tab-content-applied">
              <p className="m-0 text-body text-fg-muted">
                {t("styleguide:tabs.list", { stage: CANDIDACY_STATE_LABELS.applied, total: 12 })}
              </p>
            </TabsContent>
            <TabsContent value="interviewing" data-testid="sg-tab-content-interviewing">
              <p className="m-0 text-body text-fg-muted">
                {t("styleguide:tabs.list", {
                  stage: CANDIDACY_STATE_LABELS.interviewing,
                  total: 5,
                })}
              </p>
            </TabsContent>
            <TabsContent value="accepted" data-testid="sg-tab-content-accepted">
              <p className="m-0 text-body text-fg-muted">
                {t("styleguide:tabs.list", { stage: CANDIDACY_STATE_LABELS.accepted, total: 1 })}
              </p>
            </TabsContent>
          </Tabs>
        </Section>

        <Section id="pagination" title="Pagination">
          <Row label={t("styleguide:pagination.buttons", { page })}>
            <Pagination page={page} pageCount={8} onPageChange={setPage} />
          </Row>
          <Row label={t("styleguide:pagination.links")}>
            <Pagination page={3} pageCount={20} hrefFor={() => "#sg-pagination"} />
          </Row>
          {/* Pinned to a 16px line box: the type scale leaves line-height to the
              font, so an added row of fractional height would shift every section
              below it by a sub-pixel and move their VRT baselines for nothing. */}
          <div className="leading-4">
            <Row label={t("styleguide:pagination.candidate")}>
              <div>
                <PaginationRange
                  total={25}
                  pageSize={10}
                  page={2}
                  shownCount={10}
                  className="mb-3"
                />
                <Pagination page={2} pageCount={3} hrefFor={() => "#sg-pagination"} />
              </div>
            </Row>
          </div>
        </Section>

        <Section id="dialog" title="Dialog">
          <Row label={t("styleguide:dialog.standard")}>
            <Dialog>
              <DialogTrigger asChild>
                <Button data-testid="sg-dialog-trigger">{t("styleguide:dialog.open")}</Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{t("styleguide:job.reference")}</DialogTitle>
                  <DialogDescription>{t("styleguide:dialog.example")}</DialogDescription>
                </DialogHeader>
                <p className="m-0 text-body text-fg-muted">{t("styleguide:dialog.body")}</p>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-4"
                  data-testid="sg-dialog-toast"
                  onClick={() => toast({ title: t("styleguide:dialog.toast") })}
                >
                  {t("styleguide:action.notify")}
                </Button>
              </DialogContent>
            </Dialog>
          </Row>
          <Row label={t("styleguide:dialog.danger")}>
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="danger" data-testid="sg-dialog-danger-trigger">
                  {t("styleguide:dialog.delete")}
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{t("styleguide:dialog.question")}</DialogTitle>
                  <DialogDescription>{t("styleguide:dialog.warning")}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button>{t("styleguide:action.cancel")}</Button>
                  <Button variant="danger">{t("styleguide:action.delete")}</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </Row>
          <Row label={t("styleguide:dialog.wide")}>
            <Dialog>
              <DialogTrigger asChild>
                <Button data-testid="sg-dialog-wide-trigger">
                  {t("styleguide:dialog.openSettings")}
                </Button>
              </DialogTrigger>
              <DialogContent variant="wide">
                <DialogHeader className="m-0 shrink-0 gap-0 border-border-soft border-b py-3.5 pl-5 sm:pl-6">
                  <DialogTitle>{t("styleguide:dialog.settings")}</DialogTitle>
                </DialogHeader>
                <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-6">
                  <DialogDescription>{t("styleguide:dialog.layout")}</DialogDescription>
                  <p className="m-0 mt-2 text-body text-fg-muted">
                    {t("styleguide:dialog.content")}
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-4"
                    data-testid="sg-dialog-wide-toast"
                    onClick={() => toast({ title: t("styleguide:dialog.settingsToast") })}
                  >
                    {t("styleguide:action.notify")}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </Row>
        </Section>

        <Section id="toast" title="Toast">
          <Row label={t("styleguide:toast.variant")}>
            <Button
              data-testid="sg-toast-default"
              onClick={() => toast({ title: t("styleguide:toast.draft") })}
            >
              default
            </Button>
            <Button
              data-testid="sg-toast-success"
              onClick={() =>
                toast({
                  title: t("styleguide:toast.sent"),
                  description: t("styleguide:toast.replies"),
                  variant: "success",
                })
              }
            >
              success
            </Button>
            <Button
              data-testid="sg-toast-error"
              onClick={() =>
                toast({
                  title: t("styleguide:toast.failed"),
                  description: t("styleguide:toast.retry"),
                  variant: "error",
                })
              }
            >
              error
            </Button>
          </Row>
        </Section>

        <Section id="banner" title="Banner">
          <p className="m-0 text-fg-faint text-sub">{t("styleguide:banner.variant")}</p>
          <Banner variant="error" data-testid="sg-banner-error">
            {t("styleguide:banner.failed")}
          </Banner>
          <Banner variant="success" data-testid="sg-banner-success">
            {t("styleguide:banner.sent")}
          </Banner>
          <Banner variant="error" data-testid="sg-banner-list">
            <ul className="m-0 list-disc pl-5">
              <li>{t("styleguide:banner.title")}</li>
              <li>{t("styleguide:banner.role")}</li>
            </ul>
          </Banner>
        </Section>

        <Section id="funnel-strip" title="FunnelStrip">
          <Row label={t("styleguide:funnel.note")}>
            <FunnelStrip stages={DEMO_FUNNEL} className="w-full" />
          </Row>
        </Section>

        <Section id="page-header" title="PageHeader">
          <Row label={t("styleguide:header.full")}>
            <div className="w-full rounded-card border border-border bg-surface p-6">
              <PageHeader
                breadcrumbs={[
                  { label: t("styleguide:header.jobs"), href: "#sg-page-header" },
                  { label: t("styleguide:job.reference") },
                ]}
                title={t("styleguide:job.reference")}
                description={t("styleguide:header.summary")}
                actions={
                  <Button data-testid="sg-page-header-action">{t("styleguide:header.edit")}</Button>
                }
              />
              <p className="m-0 text-body text-fg-muted">{t("styleguide:header.body")}</p>
            </div>
          </Row>
          <Row label={t("styleguide:header.minimal")}>
            <div className="w-full rounded-card border border-border bg-surface p-6">
              <PageHeader title={t("styleguide:header.search")} />
            </div>
          </Row>
        </Section>

        <Section id="dropdown-menu" title="DropdownMenu">
          <Row label={t("styleguide:menu.context")}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" data-testid="sg-dropdown-trigger">
                  {t("styleguide:menu.company")}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuLabel>demo@example.com</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem data-testid="sg-dropdown-item">
                  {t("styleguide:menu.switch")}
                </DropdownMenuItem>
                <DropdownMenuItem>{t("styleguide:theme.switch")}</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem>{t("styleguide:menu.signOut")}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </Row>
        </Section>

        <Section id="sheet" title="Sheet">
          <Row label={t("styleguide:sheet.note")}>
            <Sheet>
              <SheetTrigger asChild>
                <Button variant="outline" data-testid="sg-sheet-trigger">
                  {t("styleguide:sheet.open")}
                </Button>
              </SheetTrigger>
              <SheetContent data-testid="sg-sheet-content">
                <SheetTitle>{t("styleguide:sheet.title")}</SheetTitle>
                <SheetDescription className="mt-1">
                  {t("styleguide:sheet.description")}
                </SheetDescription>
                <nav
                  aria-label={t("styleguide:sheet.navigation")}
                  className="mt-4 flex flex-col gap-1 text-meta"
                >
                  <p className="m-0 mt-2 mb-1 text-fg-faint text-sub">
                    {t("styleguide:table.candidate")}
                  </p>
                  <a
                    className="rounded-input px-2 py-1.5 text-fg hover:bg-ink-tint"
                    href="#sg-sheet"
                  >
                    {t("styleguide:header.search")}
                  </a>
                  <a
                    className="rounded-input px-2 py-1.5 text-fg hover:bg-ink-tint"
                    href="#sg-sheet"
                  >
                    {t("styleguide:sheet.pool")}
                  </a>
                </nav>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-4 self-start"
                  data-testid="sg-sheet-toast"
                  onClick={() => toast({ title: t("styleguide:sheet.toast") })}
                >
                  {t("styleguide:action.notify")}
                </Button>
              </SheetContent>
            </Sheet>
          </Row>
        </Section>

        <Section id="slide-over" title="SlideOver">
          <Row label={t("styleguide:panel.note")}>
            <SlideOver>
              <SlideOverTrigger asChild>
                <Button variant="outline" data-testid="sg-slide-over-trigger">
                  {t("styleguide:panel.open")}
                </Button>
              </SlideOverTrigger>
              <SlideOverContent data-testid="sg-slide-over-content">
                <SlideOverHeader data-testid="sg-slide-over-header">
                  <SlideOverTitle>{t("styleguide:panel.title")}</SlideOverTitle>
                  <SlideOverDescription>{t("styleguide:panel.description")}</SlideOverDescription>
                </SlideOverHeader>
                <div className="flex flex-col gap-4 p-6">
                  <p className="m-0 text-body text-fg-muted">{t("styleguide:panel.body")}</p>
                  <Button
                    variant="outline"
                    size="sm"
                    className="self-start"
                    data-testid="sg-slide-over-toast"
                    onClick={() => toast({ title: t("styleguide:panel.toast") })}
                  >
                    {t("styleguide:action.notify")}
                  </Button>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid="sg-slide-over-popover-trigger"
                      >
                        {t("styleguide:panel.popover")}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent data-testid="sg-slide-over-popover">
                      <p className="m-0 text-fg-muted text-sub">{t("styleguide:panel.dismiss")}</p>
                    </PopoverContent>
                  </Popover>
                  <ConfirmPopover
                    variant="danger"
                    label={t("styleguide:panel.confirm")}
                    trigger={
                      <Button variant="outline" size="sm" data-testid="sg-slide-over-cp-trigger">
                        {t("styleguide:panel.confirm")}
                      </Button>
                    }
                  >
                    <p className="m-0 text-fg text-sub" data-testid="sg-slide-over-cp-face">
                      {t("styleguide:panel.dismissConfirm")}
                    </p>
                    <Button variant="danger" size="sm">
                      {t("styleguide:action.confirm")}
                    </Button>
                  </ConfirmPopover>
                </div>
              </SlideOverContent>
            </SlideOver>
          </Row>
        </Section>

        <Section id="popover" title="Popover">
          <Row label={t("styleguide:popover.note")}>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="outline" data-testid="sg-popover-trigger">
                  {t("styleguide:popover.choose")}
                </Button>
              </PopoverTrigger>
              <PopoverContent data-testid="sg-popover-content" className="flex w-72 flex-col gap-3">
                <Field label={t("styleguide:popover.reason")}>
                  <Select defaultValue="">
                    <option value="">{t("styleguide:select.none")}</option>
                    <option value="skills">{t("styleguide:popover.skills")}</option>
                    <option value="timing">{t("styleguide:popover.timing")}</option>
                  </Select>
                </Field>
                <div className="flex justify-end gap-2">
                  <PopoverClose asChild>
                    <Button size="sm">{t("styleguide:action.cancel")}</Button>
                  </PopoverClose>
                  <Button variant="solid" size="sm">
                    {t("styleguide:popover.apply")}
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </Row>
        </Section>

        <Section id="disclosure" title="Disclosure">
          <Row label={t("styleguide:disclosure.closed")}>
            <Disclosure>
              <DisclosureTrigger data-testid="sg-disclosure-trigger">
                {t("styleguide:disclosure.summary")}
              </DisclosureTrigger>
              <DisclosureContent data-testid="sg-disclosure-content">
                <p className="m-0 mt-2 text-body text-fg-muted">
                  {t("styleguide:disclosure.body")}
                </p>
              </DisclosureContent>
            </Disclosure>
          </Row>
          <Row label={t("styleguide:disclosure.open")}>
            <Disclosure defaultOpen>
              <DisclosureTrigger>{t("styleguide:disclosure.ended")}</DisclosureTrigger>
              <DisclosureContent>
                <p className="m-0 mt-2 text-body text-fg-muted">
                  {t("styleguide:disclosure.controlled")}
                </p>
              </DisclosureContent>
            </Disclosure>
          </Row>
        </Section>

        <Section id="confirm" title="Confirm">
          <Row label={t("styleguide:confirm.idle")}>
            <Confirm
              trigger={
                <Button data-testid="sg-confirm-trigger">{t("styleguide:confirm.withdraw")}</Button>
              }
              question={t("styleguide:confirm.question")}
            >
              <Button variant="danger">{t("styleguide:confirm.submit")}</Button>
            </Confirm>
          </Row>
          <Row label={t("styleguide:confirm.armed")}>
            <Confirm
              trigger={<Button variant="danger">{t("styleguide:confirm.erase")}</Button>}
              question={t("styleguide:confirm.warning")}
              variant="danger"
              armed={dangerArmed}
              onArmedChange={setDangerArmed}
              className="w-full"
            >
              <Button variant="danger">{t("styleguide:confirm.delete")}</Button>
            </Confirm>
          </Row>
        </Section>

        <Section id="confirm-popover" title="ConfirmPopover">
          <Row label={t("styleguide:confirmPopover.note")}>
            <ConfirmPopover
              variant="danger"
              label={t("styleguide:confirmPopover.pass")}
              trigger={
                <Button data-testid="sg-confirm-popover-trigger">
                  {t("styleguide:confirmPopover.pass")}
                </Button>
              }
            >
              <p className="m-0 text-body text-fg">{t("styleguide:confirmPopover.body")}</p>
              <Button variant="danger" data-testid="sg-confirm-popover-confirm">
                {t("styleguide:confirmPopover.confirm")}
              </Button>
            </ConfirmPopover>
          </Row>
        </Section>

        <Section id="busy" title={t("styleguide:busy.heading")}>
          <Row label={t("styleguide:busy.button")}>
            <Button variant="outline" busy>
              {t("styleguide:busy.rewrite")}
            </Button>
            <Button variant="solid" busy disabled>
              {t("styleguide:busy.save")}
            </Button>
            <Button variant="outline">{t("styleguide:busy.idle")}</Button>
          </Row>
          <Row label={t("styleguide:busy.inline")}>
            <p aria-busy="true" className="m-0 flex items-center gap-1.5 text-fg-muted text-sub">
              <Spinner />
              {t("styleguide:busy.import")}
            </p>
          </Row>
        </Section>

        <FragmentPoint point={styleguideSectionsPoint} />
      </main>
    </div>
  );
}
