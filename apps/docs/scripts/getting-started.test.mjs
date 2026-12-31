import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// Locale-matrix content contract for the first-use guide. Every locale quotes
// the same catalog-key identity, so a UI rename reddens every shipped guide
// instead of leaving one locale describing screens that no longer exist.

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTENT = join(HERE, "..", "content", "docs");
const WEB_LOCALES = join(HERE, "..", "..", "web", "app", "locales");
const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"];

function stripFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  return { frontmatter: match ? match[1] : "", body: match ? text.slice(match[0].length) : text };
}

function headings(body) {
  return body
    .split("\n")
    .map((line) => line.match(/^(#+)\s+(.*\S)\s*$/))
    .filter(Boolean)
    .map((match) => ({ level: match[1].length, text: match[2] }));
}

// The optional-AI sentence must open the guide, before any path is walked.
const OPTIONAL_AI_INTRO = { en: "optional", ja: "任意", "zh-Hans": "可选", "zh-Hant": "可選" };

// [namespace, key] — a value holding an ICU placeholder is quoted by the
// screen text that precedes its first `{` (the placeholder is filled per
// pair and cannot appear in a guide; the space before it is not screen text).
const PINS = [
  ["home", "landing.createAgent"],
  ["home", "landing.signInCandidate"],
  ["auth", "signup.title"],
  ["auth", "status.emailVerified"],
  ["auth", "legalRevision.firstTitle"],
  ["auth", "legalRevision.consentButton"],
  ["auth", "candidateOnboarding.skipButton"],
  ["onboarding", "profileFooter.next"],
  ["onboarding", "profileFooter.skipNote"],
  ["onboarding", "conditionsFooter.next"],
  ["onboarding", "conditionsFooter.skipNote"],
  ["onboarding", "header.title"],
  ["onboarding", "header.intentInactive"],
  ["onboarding", "footer.home"],
  ["connections", "connect.heading"],
  ["home", "candidate.noMaterialNote"],
  ["search", "tabs.browse"],
  ["search", "job.tellInterested"],
  ["search", "job.save"],
  ["decisions", "kind.match"],
  ["decisions", "action.matchInterest"],
  ["decisions", "action.proposalInterested"],
  ["decisions", "card.termsTitle"],
  ["decisions", "card.termsBrief"],
  ["interestRoom", "thread.sys.mutualOpened"],
  ["interestRoom", "thread.rail.requestProposal"],
  ["materialRequests", "room.heading"],
  ["decisions", "kind.slot"],
  ["decisions", "action.slotNoneFit"],
  ["decisions", "card.availabilityNoteLabel"],
  ["engagements", "rail.confirmedSlot"],
  ["engagements", "rail.confirmedSlotIcs"],
  ["engagements", "rail.cancelInterview"],
  ["decisions", "kind.continue"],
  ["auth", "orgSignin.title"],
  ["auth", "orgSignup.title"],
  ["auth", "orgSignup.submit"],
  ["auth", "orgSignup.verifyTitle"],
  ["auth", "staffOnboarding.twoFactorHeading"],
  ["auth", "security.twoFactorStart"],
  ["auth", "staffOnboarding.waiveButton"],
  ["org", "members.inviteOpen"],
  ["org", "members.inviteModalTitle"],
  ["auth", "invitation.title"],
  ["org", "role.admin"],
  ["org", "role.member"],
  ["org", "role.evaluator"],
  ["jobs", "list.create"],
  ["jobs", "new.submit"],
  ["jobs", "brief.publish.publishNow"],
  ["jobs", "status.published"],
  ["jobs", "externalPublication.heading"],
  ["jobs", "externalPublication.publish"],
  ["jobs", "externalPublication.marketUnpublished"],
  ["jobs", "externalPublication.toast.withdrawn"],
  ["staffDecisions", "kind.matched"],
  ["jobs", "room.people.heading"],
  ["candidates", "candidateDetail.anonymousNote"],
  ["staffDecisions", "action.propose"],
  ["candidates", "room.propose.cannot"],
  ["jobs", "public.face.paused.title"],
  ["messages", "slots.propose"],
  ["messages", "slots.confirm"],
  ["settings", "privacy.title"],
  ["settings", "privacy.materialsHeading"],
  ["settings", "privacy.rail.stage.private"],
  ["settings", "privacy.rail.stage.on_match"],
  ["settings", "privacy.rail.stage.on_scheduling"],
  ["settings", "privacy.rail.stage.on_interview_passed"],
  ["settings", "privacy.sharedHeading"],
  ["settings", "privacy.refusalsHeading"],
  ["settings", "refusals.lead"],
  ["settings", "refusals.addHeading"],
  ["settings", "refusals.revoke"],
  ["settings", "refusals.revokeConfirm"],
  ["settings", "privacy.historyTitle"],
  ["decisions", "action.materialShare"],
  ["decisions", "action.materialDecline"],
  ["decisions", "action.phoneAdd"],
  ["decisions", "card.materialWhyPrivate"],
  ["profile", "materials.shareWithdraw"],
  ["engagements", "ended.contactsRemain"],
  ["auth", "errors.emailNotVerified"],
  ["decisions", "refusal.refused_organization"],
  ["decisions", "refusal.contact_not_registered"],
  ["intent", "refusal.pair_not_formed"],
  ["connections", "connect.firstWordNote"],
];

function lookup(catalog, key) {
  return key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), catalog);
}

function quotedForm(value) {
  const cut = value.indexOf("{");
  const textBeforePlaceholder = cut === -1 ? value : value.slice(0, cut);
  return textBeforePlaceholder.trimEnd();
}

function assertCatalogPins(locale, body, loadCatalog) {
  const catalogs = new Map();
  for (const [namespace, key] of PINS) {
    if (!catalogs.has(namespace)) catalogs.set(namespace, loadCatalog(namespace));
    const value = lookup(catalogs.get(namespace), key);
    assert.equal(typeof value, "string", `${locale}:${namespace}:${key} must be a string`);
    const quoted = quotedForm(value);
    assert.ok(quoted.length > 0, `${locale}:${namespace}:${key} must have quotable screen text`);
    assert.ok(body.includes(quoted), `${locale} guide must quote ${namespace}:${key}: ${quoted}`);
  }
}

function loadShippedCatalog(locale) {
  return (namespace) =>
    JSON.parse(readFileSync(join(WEB_LOCALES, locale, `${namespace}.json`), "utf8"));
}

for (const locale of LOCALES) {
  const raw = readFileSync(join(CONTENT, locale, "getting-started.mdx"), "utf8");
  const { frontmatter, body } = stripFrontmatter(raw);

  test(`getting-started ${locale}: page is titled, described, and opens by saying AI is optional`, () => {
    assert.match(frontmatter, /^title: .+$/m);
    assert.match(frontmatter, /^description: .{20,}$/m);
    assert.ok(body.split("\n\n")[0].includes(OPTIONAL_AI_INTRO[locale]));
  });

  test(`getting-started ${locale}: headings are h2 and h3 only, never underlined, and unique`, () => {
    const found = headings(body);
    assert.deepEqual(
      found.filter(({ level }) => level !== 2 && level !== 3),
      [],
    );
    assert.deepEqual(
      body.split("\n").filter((line) => /^(-+|=+)\s*$/.test(line)),
      [],
    );
    assert.equal(new Set(found.map(({ text }) => text)).size, found.length, "anchors are unique");
  });

  test(`getting-started ${locale}: every shared pin is the locale's shipped catalog value verbatim`, () => {
    assertCatalogPins(locale, body, loadShippedCatalog(locale));
  });

  test(`getting-started ${locale}: internal links are locale-free and English-only targets are marked`, () => {
    const links = [...raw.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]);
    assert.ok(links.length > 0);
    assert.deepEqual(links.filter(isLocalePrefixedDocsLink), []);
    assert.ok(isLocalePrefixedDocsLink("/ja/docs/faq"));
    assert.ok(isLocalePrefixedDocsLink("https://matchwire.dev/zh-Hant/docs/faq#why"));
    assert.ok(!isLocalePrefixedDocsLink("/docs/faq"));
    assert.ok(links.includes("/docs/faq"));
    assert.ok(links.includes("/docs/connect"));
    assert.ok(links.includes("/docs/connect/org"));
    assert.deepEqual(englishOnlyLinksWithoutNote(locale, raw), []);
  });
}

const ENGLISH_ONLY_NOTE = { ja: "（英語）", "zh-Hans": "（英文）", "zh-Hant": "（英文）" };

/** A docs link that names a locale, relative or on the docs origin — the guide links locale-free. */
function isLocalePrefixedDocsLink(href) {
  return /^(?:https?:\/\/matchwire\.dev)?\/(?:en|ja|zh-Hans|zh-Hant)\/docs(?:[/#?]|$)/.test(href);
}

function nativePageExists(locale, slug) {
  return (
    existsSync(join(CONTENT, locale, `${slug}.mdx`)) ||
    existsSync(join(CONTENT, locale, slug, "index.mdx"))
  );
}

/** Links from a translated page to a page that has no translation, missing the "(English)" note on their line. */
function englishOnlyLinksWithoutNote(locale, raw) {
  if (locale === "en") return [];
  const missing = [];
  for (const line of raw.split("\n")) {
    for (const match of line.matchAll(/\]\(\/docs\/([^)\s]+)\)/g)) {
      const slug = match[1].split(/[#?]/, 1)[0];
      if (nativePageExists(locale, slug)) continue;
      if (!line.includes(ENGLISH_ONLY_NOTE[locale])) missing.push(slug);
    }
  }
  return missing;
}
