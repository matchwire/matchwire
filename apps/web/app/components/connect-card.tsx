import { type CSSProperties, useState } from "react";
import { useTranslation } from "react-i18next";
import { pageRailHeight } from "../lib/page-rail-height";
import { Button } from "./ui/button";
import { cn, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

/**
 * The one connect body, shared by both realms' ready pages and settings
 * AI tabs: the derived MCP URL (or its honest unset line — never a
 * synthesized URL), per-client steps rendered from the catalog regardless of
 * docs configuration, the one-time browser authorization line, and the
 * paste-ready first message. The body is three sections — URL, steps, first
 * word — that the two faces arrange differently (D-081): the
 * settings AI tabs keep `ConnectCardBody`'s container-query columns (URL →
 * steps | first word), while the ready pages lay `ReadyConnectBlock` out as two
 * equal columns from 981px (D-122) — a body card (URL → first
 * word) beside a rail of steps of the same width. Testids inside the sections are
 * identical on both faces; consumers scope queries through the root testid.
 * No face carries an introduction below the heading of the block, a note on
 * the Claude Code CLI, a note on delegation or a link to it (D-080): a
 * candidate reviews delegation on the settings coordinator tab, reached
 * through the shell's settings entry.
 */

const CONNECT_PRODUCTS = ["claude", "codex"] as const;
export type ConnectProduct = (typeof CONNECT_PRODUCTS)[number];

/** Steps per client, selected from the closed product vocabulary (the
 * `connect.steps.*` preserve pattern in i18next.config.ts). */
const STEP_KEYS = ["one", "two", "three", "four"] as const;

const SECTION_HEADING = "mb-0.5 font-normal text-fg-faint text-sub tracking-kicker";
const LINK_CLASSES = STANDALONE_LINK_CLASSES;
const CARD_FRAME = "min-w-0 rounded-card border border-border-soft bg-surface p-5 shadow-card";

/** SSR-safe client copy (the click handler only runs in the browser). */
function CopyButton({ value, testId }: { value: string; testId: string }) {
  const { t } = useTranslation("connections");
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      data-testid={testId}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }}
    >
      {copied ? t("connect.copied") : t("connect.copy")}
    </Button>
  );
}

/** The connect URL with its copy control, or the honest unset line. */
function ConnectUrlSection({
  mcpUrl,
  streamlined,
}: {
  mcpUrl: string | null;
  /** /ready omits explanations already covered by the surrounding onboarding flow. */
  streamlined: boolean;
}) {
  const { t } = useTranslation("connections");
  return (
    <section className="space-y-2">
      <h3 className={SECTION_HEADING}>{t("connect.urlHeading")}</h3>
      {mcpUrl === null ? (
        <p className="text-fg-faint text-sub" data-testid="mcp-url-pending">
          {t("connect.urlPending")}
        </p>
      ) : (
        <div className="space-y-1">
          {streamlined ? null : <p className="text-fg-muted text-sub">{t("connect.urlIntro")}</p>}
          <div className="mt-2.5 mb-1 flex items-center gap-2">
            <code
              className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-input border border-border bg-surface-2 px-3 py-2 text-fg text-meta"
              data-testid="mcp-url"
            >
              {mcpUrl}
            </code>
            <CopyButton value={mcpUrl} testId="mcp-url-copy" />
          </div>
        </div>
      )}
    </section>
  );
}

/** Per-client steps: two tabs, four catalog steps each, the codex snippet
 * and the optional external manual link. */
function ConnectStepsSection({
  mcpUrl,
  docsUrls,
  defaultProduct,
}: {
  mcpUrl: string | null;
  docsUrls: Record<ConnectProduct, string | null>;
  /** Initially selected client tab; static SSR mounts only this tab's panel. */
  defaultProduct: ConnectProduct;
}) {
  const { t } = useTranslation("connections");
  return (
    <section className="space-y-2">
      <h3 className={SECTION_HEADING}>{t("connect.productsHeading")}</h3>
      <Tabs defaultValue={defaultProduct}>
        <TabsList>
          <TabsTrigger value="claude">{t("connect.tab.claude")}</TabsTrigger>
          <TabsTrigger value="codex">{t("connect.tab.codex")}</TabsTrigger>
        </TabsList>
        {CONNECT_PRODUCTS.map((product) => {
          const docsUrl = docsUrls[product];
          return (
            <TabsContent key={product} value={product}>
              <div className="space-y-2">
                {mcpUrl === null ? null : (
                  <ol
                    className="list-decimal space-y-1.5 pl-5 text-fg-muted text-sub"
                    data-testid={`connect-steps-${product}`}
                  >
                    {STEP_KEYS.map((step) => (
                      <li key={step}>
                        {t(`connect.steps.${product}.${step}`)}
                        {product === "codex" && step === "two" ? (
                          <pre className="mt-1.5 mb-0 whitespace-pre-wrap break-all rounded-input border border-border bg-surface-2 px-3 py-2 text-fg text-meta">
                            <code data-testid="codex-snippet">{`[mcp_servers.matchwire]\nurl = "${mcpUrl}"`}</code>
                          </pre>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                )}
                {/* A configured docs origin adds the external manual on
                      top of the steps; absent, no link row at all. */}
                {docsUrl === null ? null : (
                  <p className="text-sub">
                    <a
                      href={docsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={LINK_CLASSES}
                      data-testid={`manual-link-${product}`}
                    >
                      {t("connect.manualMore")}
                    </a>
                  </p>
                )}
              </div>
            </TabsContent>
          );
        })}
      </Tabs>
    </section>
  );
}

/** One starter prompt plus guidance for connected and unconnected use. */
function FirstWordSection({ streamlined }: { streamlined: boolean }) {
  const { t } = useTranslation("connections");
  const firstWord = t("connect.firstWord");
  return (
    <div className="space-y-2">
      <h3 className={SECTION_HEADING}>{t("connect.firstWordHeading")}</h3>
      {streamlined ? null : (
        <p className="text-fg-muted text-sub" data-testid="ready-first-word-hint">
          {t("connect.firstWordHint")}
        </p>
      )}
      <div className="mt-2.5 mb-1 flex items-center gap-2">
        <code
          // A sentence, not a URL: it wraps between words, and a word that cannot fit still breaks.
          className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere rounded-input border border-border bg-surface-2 px-3 py-2 text-fg text-meta"
          data-testid="ready-first-word"
        >
          {firstWord}
        </code>
        <CopyButton value={firstWord} testId="first-word-copy" />
      </div>
      {streamlined ? null : (
        <p className="text-fg-muted text-sub" data-testid="ready-first-word-note">
          {t("connect.firstWordNote")}
        </p>
      )}
    </div>
  );
}

/**
 * The settings AI tabs' body below their own heading: the connect
 * URL, the one-time authorization line and the per-client steps in the left
 * column, the first-word block in the right — extracted so the candidate
 * and staff AI tabs render the same body frameless (section-direct, no
 * card) without the two drifting. The host must provide an `@container`
 * ancestor (both tabs' wrapper sections carry the class) — the two-column
 * split reads the CONTAINER's width, not the viewport's, so inside the
 * settings modal's ~620px column it stays one column at any screen width.
 */
export function ConnectCardBody({
  mcpUrl,
  docsUrls,
  defaultProduct = "claude",
}: {
  mcpUrl: string | null;
  docsUrls: Record<ConnectProduct, string | null>;
  /** Initially selected client tab; static SSR mounts only this tab's panel. */
  defaultProduct?: ConnectProduct;
}) {
  const { t } = useTranslation("connections");
  if (mcpUrl === null)
    return (
      <div className="mt-3 space-y-4">
        <ConnectUrlSection mcpUrl={null} streamlined={false} />
        {docsUrls.claude || docsUrls.codex ? (
          <ConnectStepsSection mcpUrl={null} docsUrls={docsUrls} defaultProduct={defaultProduct} />
        ) : null}
      </div>
    );
  return (
    <div
      className="mt-3 grid grid-cols-1 items-start gap-6 @min-[901px]:grid-cols-(--connect-cols)"
      style={{ "--connect-cols": "minmax(0,1.2fr) minmax(0,1fr)" } as CSSProperties}
    >
      <div className="space-y-4">
        <ConnectUrlSection mcpUrl={mcpUrl} streamlined={false} />
        <p className="text-fg-muted text-sub" data-testid="auth-flow">
          {t("connect.authFlow")}
        </p>
        <ConnectStepsSection mcpUrl={mcpUrl} docsUrls={docsUrls} defaultProduct={defaultProduct} />
      </div>
      <FirstWordSection streamlined={false} />
    </div>
  );
}

/**
 * /ready's connect block (D-081, D-122): body and rail as
 * two equal columns (`grid-cols-2` = `minmax(0,1fr)` × 2) from 981px, the
 * canonical `.workspace` breakpoint, one column below it — not a variant of
 * the /profile · /conditions workspace (whose fixed 380px rail belongs to a
 * body that is the editing column), but its own vessel: two readings of the
 * same weight, the thing to paste and where to paste it. The body card
 * carries the heading (no optional badge — D-108: connection being optional is
 * lived, not labelled), the connect URL and, directly under it, the first
 * word; the sticky rail carries the per-client steps. Narrow widths stack
 * body first, rail after, in DOM order — no `order-*`. The root section
 * carries the surface testid so e2e keeps finding the URL and the claude
 * steps inside `ready-connect`.
 */
export function ReadyConnectBlock({
  mcpUrl,
  docsUrls,
  defaultProduct = "claude",
  testId,
}: {
  mcpUrl: string | null;
  docsUrls: Record<ConnectProduct, string | null>;
  /** Initially selected client tab; static SSR mounts only this tab's panel. */
  defaultProduct?: ConnectProduct;
  /** Root testid of the surface (`ready-connect` on /ready). */
  testId: string;
}) {
  const { t } = useTranslation("connections");
  return (
    <section
      className="grid grid-cols-1 items-start gap-5 min-[981px]:grid-cols-2"
      aria-label={t("connect.heading")}
      data-testid={testId}
    >
      <div className={CARD_FRAME} data-testid="ready-connect-card">
        <h2 className="m-0 mb-1 font-bold text-fg text-title">{t("connect.heading")}</h2>
        <div className="mt-3 space-y-4">
          <ConnectUrlSection mcpUrl={mcpUrl} streamlined />
          {mcpUrl === null ? null : <FirstWordSection streamlined />}
        </div>
      </div>
      {mcpUrl || docsUrls.claude || docsUrls.codex ? (
        <aside
          ref={pageRailHeight}
          className={cn(CARD_FRAME, "min-[981px]:page-rail")}
          aria-label={t("connect.productsHeading")}
          data-testid="ready-connect-rail"
        >
          <ConnectStepsSection
            mcpUrl={mcpUrl}
            docsUrls={docsUrls}
            defaultProduct={defaultProduct}
          />
        </aside>
      ) : null}
    </section>
  );
}
