import type { SocialProfile } from "./candidate";

/**
 * Link-display derivation table: pure functions derive both the display form for one URL (known networks use an
 * icon and username; generic URLs use a favicon and domain) and its mapping to the existing
 * `basics.profiles[]` contract. No contract change: every return value fits the existing `socialProfileSchema`.
 * For host matching, strip `www.`,
 * then require an exact match or a `.<host>` suffix match.
 */

/** Canonical ID stored in `SocialProfile.network` for a generic URL. */
export const WEB_LINK_NETWORK = "web";

export interface KnownLinkNetwork {
  /** Canonical lowercase id stored in `SocialProfile.network` (e.g. `"github"`). */
  readonly id: string;
  /** Display name (mock `name`). */
  readonly displayName: string;
  /** Monogram badge text (mock `mono`; real logo SVGs are deferred pending trademark clearance). */
  readonly monogram: string;
  /** Matching hosts, lowercase and without `www.`. */
  readonly hosts: readonly string[];
  /** Per-network username extraction rule (path segments → username). */
  readonly username: (segments: readonly string[]) => string | undefined;
}

/** Default rule: use the first path segment verbatim, without normalizing markers such as `@`. */
const firstSegment = (segments: readonly string[]): string | undefined => segments[0];

export const KNOWN_LINK_NETWORKS: readonly KnownLinkNetwork[] = [
  {
    id: "github",
    displayName: "GitHub",
    monogram: "GH",
    hosts: ["github.com"],
    username: firstSegment,
  },
  {
    id: "x",
    displayName: "X",
    monogram: "X",
    hosts: ["x.com", "twitter.com"],
    username: firstSegment,
  },
  {
    id: "linkedin",
    displayName: "LinkedIn",
    monogram: "in",
    hosts: ["linkedin.com"],
    // LinkedIn uses `/in/<username>`, so skip the first `in` segment.
    username: (segments) => (segments[0] === "in" ? segments[1] : undefined),
  },
  { id: "zenn", displayName: "Zenn", monogram: "Z", hosts: ["zenn.dev"], username: firstSegment },
  {
    id: "qiita",
    displayName: "Qiita",
    monogram: "Q",
    hosts: ["qiita.com"],
    username: firstSegment,
  },
  { id: "note", displayName: "note", monogram: "n", hosts: ["note.com"], username: firstSegment },
];

export type ParsedLink =
  | {
      kind: "network";
      /** Canonical network id (`"github"` …) — what gets stored. */
      network: string;
      displayName: string;
      monogram: string;
      username?: string;
      host: string;
      /** Normalized (`URL.href`) form — the stored/dedupe key. */
      url: string;
    }
  | { kind: "site"; host: string; url: string };

/**
 * Classify one URL for display. Invalid and non-HTTP(S) URLs return `null`, matching the mock's `linkInfo`
 * acceptance range. Persistence does not enforce HTTPS; it follows the contract's `z.url()` gate.
 */
export function parseLinkUrl(raw: string): ParsedLink | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const network = KNOWN_LINK_NETWORKS.find((candidate) =>
    candidate.hosts.some((h) => host === h || host.endsWith(`.${h}`)),
  );
  if (network === undefined) return { kind: "site", host, url: url.href };
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  const username = network.username(segments);
  return {
    kind: "network",
    network: network.id,
    displayName: network.displayName,
    monogram: network.monogram,
    ...(username === undefined ? {} : { username }),
    host,
    url: url.href,
  };
}

/** The links editor's canonical duplicate key; invalid legacy values remain byte-identical. */
export function normalizeLinkUrl(raw: string): string {
  return parseLinkUrl(raw)?.url ?? raw;
}

/**
 * Map the link UI representation into the contract: known networks use a canonical id plus a derived username;
 * general URLs use `network: "web"`. The return value always satisfies the existing `socialProfileSchema`.
 */
export function linkUrlToSocialProfile(raw: string): SocialProfile | null {
  const parsed = parseLinkUrl(raw);
  if (parsed === null) return null;
  if (parsed.kind === "site") return { network: WEB_LINK_NETWORK, url: parsed.url };
  return {
    network: parsed.network,
    ...(parsed.username === undefined ? {} : { username: parsed.username }),
    url: parsed.url,
  };
}
