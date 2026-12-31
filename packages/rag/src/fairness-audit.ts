import { type AnyDb, impressions } from "@matchwire/db";
import { and, asc, gte, like, lt, sql } from "drizzle-orm";

/**
 * The exposure-fairness audit behind `pnpm --filter @matchwire/rag
 * match:fairness-audit` (ADR-0107 measurement of record): pure Skew@k / NDKL
 * (Geyik et al., KDD 2019) and item-exposure concentration over the
 * impressions log, folded into the ranked lists the engine actually served.
 * The audit READS ONLY (never writes), emits aggregates only — no per-viewer
 * rows — and names its qualified-pool proxy in the report header: the
 * logged returned set stands in for the qualified pool (the ADR-0107 Stage1
 * proxy), which inherits whatever bias retrieval itself has.
 */

/** The ADR-0107 Stage1 qualified-pool proxy statement, stamped on every report. */
export const QUALIFIED_POOL_PROXY =
  "logged returned set (ADR-0107 Stage1 proxy — retrieval bias is inherited, not neutralized)";

function isSkewDefined(share: number, target: number) {
  return share > 0 && target > 0;
}

/**
 * Skew@k per bucket: `ln(share-in-top-k / target-share)`. `null` when the
 * value is undefined (the bucket never appears in the top k, or has no
 * positive target) — an audit must say "no evidence", never fake a number.
 */
export function skewAtK(
  ranking: readonly string[],
  buckets: ReadonlyMap<string, string>,
  targets: ReadonlyMap<string, number>,
  k: number,
): Map<string, number | null> {
  const top = ranking.slice(0, Math.max(0, k));
  const shares = new Map<string, number>();
  for (const item of top) {
    const bucket = buckets.get(item);
    if (bucket === undefined) continue;
    shares.set(bucket, (shares.get(bucket) ?? 0) + 1 / top.length);
  }
  const skew = new Map<string, number | null>();
  for (const [bucket, target] of targets) {
    const share = shares.get(bucket) ?? 0;
    skew.set(bucket, isSkewDefined(share, target) ? Math.log(share / target) : null);
  }
  return skew;
}

/**
 * NDKL (Geyik): the position-discounted average KL divergence of every
 * ranked prefix's bucket distribution from the target distribution,
 * normalized by the discount mass `Z = Σ 1/log2(i+1)`. Unmapped items count
 * toward prefix length (they dilute every bucket's share) but carry no
 * bucket mass of their own. `Infinity` when some prefix holds mass on a
 * zero-target bucket.
 */
export function ndkl(
  ranking: readonly string[],
  buckets: ReadonlyMap<string, string>,
  targets: ReadonlyMap<string, number>,
): number {
  if (ranking.length === 0) return 0;
  let z = 0;
  let sum = 0;
  const counts = new Map<string, number>();
  ranking.forEach((item, index) => {
    const bucket = buckets.get(item);
    if (bucket !== undefined) counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    const discount = 1 / Math.log2(index + 2);
    z += discount;
    let kl = 0;
    for (const [countedBucket, count] of counts) {
      const p = count / (index + 1);
      const q = targets.get(countedBucket) ?? 0;
      kl += q > 0 ? p * Math.log(p / q) : Number.POSITIVE_INFINITY;
    }
    sum += discount * kl;
  });
  return sum / z;
}

/** One logged ranked list, reassembled from its impression rows. */
export interface ServedList {
  rankerVersion: string;
  surface: string;
  /** Item refs in served rank order. */
  items: string[];
}

/** One impression row reduced to what the audit folds. */
export interface AuditExposure {
  viewerToken: string;
  setHash: string;
  occurredAt: Date;
  rankerVersion: string;
  surface: string;
  rank: number;
  itemRef: string;
}

/**
 * Fold impression rows into the ranked lists the engine served, grouped by
 * `(viewer_token, set_hash, occurred_at)` — the exposure-log identity of one
 * returned set. Pure; rows may arrive in any order.
 */
export function foldServedLists(rows: readonly AuditExposure[]): ServedList[] {
  const groups = new Map<string, AuditExposure[]>();
  for (const row of rows) {
    const key = `${row.viewerToken}|${row.setHash}|${row.occurredAt.toISOString()}`;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [row]);
    else list.push(row);
  }
  return [...groups.values()].map((members) => {
    members.sort((a, b) => a.rank - b.rank);
    const head = members[0];
    return {
      rankerVersion: head?.rankerVersion ?? "",
      surface: head?.surface ?? "",
      items: members.map((member) => member.itemRef),
    };
  });
}

/** Per-`ranker_version × surface` aggregate — the report's unit. */
export interface AuditSegment {
  rankerVersion: string;
  surface: string;
  lists: number;
  impressions: number;
  /** Distinct items exposed in this segment. */
  items: number;
  /** Examination-weighted exposure concentration (weights `1/log2(rank+2)`). */
  exposure: {
    /** The single largest item share of total exposure weight. */
    topShare: number;
    /** Herfindahl index Σ share² — 1/items (even) … 1 (all on one item). */
    herfindahl: number;
  };
  /** Present only when a bucket mapping was supplied. */
  fairness?: {
    k: number;
    /** Per-bucket mean Skew@k across lists; null = never defined on any list. */
    skewAtK: Record<string, number | null>;
    /** Mean NDKL across lists; null when infinite (mass on a zero-target bucket). */
    ndkl: number | null;
  };
}

/** The optional bucket mapping + targets the Skew/NDKL metrics need. */
export interface AuditMapping {
  buckets: ReadonlyMap<string, string>;
  targets: ReadonlyMap<string, number>;
  k: number;
}

/**
 * Aggregate served lists into per-segment audit rows (pure). Exposure
 * concentration always; Skew@k / NDKL only when a mapping is supplied —
 * averaged across the segment's lists, never reported per viewer.
 */
export function auditSegments(
  lists: readonly ServedList[],
  mapping?: AuditMapping,
): AuditSegment[] {
  const segments = new Map<string, ServedList[]>();
  for (const list of lists) {
    const key = `${list.rankerVersion}|${list.surface}`;
    const bucket = segments.get(key);
    if (bucket === undefined) segments.set(key, [list]);
    else bucket.push(list);
  }
  return [...segments.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, segmentLists]) => {
      const head = segmentLists[0];
      const weightByItem = new Map<string, number>();
      let totalWeight = 0;
      let impressionCount = 0;
      for (const list of segmentLists) {
        list.items.forEach((item, rank) => {
          const weight = 1 / Math.log2(rank + 2);
          weightByItem.set(item, (weightByItem.get(item) ?? 0) + weight);
          totalWeight += weight;
          impressionCount += 1;
        });
      }
      const shares = [...weightByItem.values()].map((weight) => weight / totalWeight);
      const segment: AuditSegment = {
        rankerVersion: head?.rankerVersion ?? "",
        surface: head?.surface ?? "",
        lists: segmentLists.length,
        impressions: impressionCount,
        items: weightByItem.size,
        exposure: {
          topShare: shares.length === 0 ? 0 : Math.max(...shares),
          herfindahl: shares.reduce((sum, share) => sum + share * share, 0),
        },
      };
      if (mapping !== undefined) {
        const skewSums = new Map<string, { sum: number; count: number }>();
        let ndklSum = 0;
        let ndklCount = 0;
        let ndklInfinite = false;
        for (const list of segmentLists) {
          for (const [bucket, value] of skewAtK(
            list.items,
            mapping.buckets,
            mapping.targets,
            mapping.k,
          )) {
            if (value === null) continue;
            const entry = skewSums.get(bucket) ?? { sum: 0, count: 0 };
            entry.sum += value;
            entry.count += 1;
            skewSums.set(bucket, entry);
          }
          const listNdkl = ndkl(list.items, mapping.buckets, mapping.targets);
          if (Number.isFinite(listNdkl)) {
            ndklSum += listNdkl;
            ndklCount += 1;
          } else {
            ndklInfinite = true;
          }
        }
        segment.fairness = {
          k: mapping.k,
          skewAtK: Object.fromEntries(
            [...mapping.targets.keys()].sort().map((bucket) => {
              const entry = skewSums.get(bucket);
              const meanSkew = entry === undefined ? null : entry.sum / entry.count;
              return [bucket, meanSkew];
            }),
          ),
          ndkl: ndklInfinite || ndklCount === 0 ? null : ndklSum / ndklCount,
        };
      }
      return segment;
    });
}

/** The JSON report the audit CLI emits, assembled by {@link buildAuditReport}. */
export interface AuditReport {
  /** Names what stands in for the qualified pool, so no report overstates itself. */
  qualifiedPoolProxy: string;
  /** The audited window as ISO-8601 bounds — the report is self-describing offline. */
  window: { from: string; to: string };
  /** Present only when a fairness policy was supplied — never a null key. */
  policyId?: string;
  segments: AuditSegment[];
}

/**
 * Assemble the audit report (pure): the ADR-0107 qualified-pool-proxy
 * statement stamped verbatim, the window serialized to ISO-8601, the policy
 * id only when a policy was supplied, and the {@link auditSegments}
 * aggregates. The CLI entry serializes this object as-is.
 */
export function buildAuditReport(
  lists: readonly ServedList[],
  window: { from: Date; to: Date },
  policy?: { policyId: string; mapping: AuditMapping },
): AuditReport {
  return {
    qualifiedPoolProxy: QUALIFIED_POOL_PROXY,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    ...(policy !== undefined && { policyId: policy.policyId }),
    segments: auditSegments(lists, policy?.mapping),
  };
}

/**
 * Read the audit window's match-family impressions (SELECT only — the audit
 * never writes). Platform-scope, like the trainer: exposure equity is a
 * marketplace property, not an organization report.
 */
export async function readAuditWindow(
  db: AnyDb,
  window: { from: Date; to: Date },
): Promise<AuditExposure[]> {
  const rows = await db
    .select({
      viewerToken: impressions.viewerToken,
      setHash: impressions.setHash,
      occurredAt: impressions.occurredAt,
      rankerVersion: impressions.rankerVersion,
      surface: impressions.surface,
      rank: impressions.rank,
      itemRef: impressions.itemRef,
    })
    .from(impressions)
    .where(
      and(
        gte(impressions.occurredAt, window.from),
        lt(impressions.occurredAt, window.to),
        like(impressions.rankerVersion, "match:%"),
      ),
    )
    .orderBy(
      asc(impressions.occurredAt),
      asc(impressions.viewerToken),
      asc(impressions.setHash),
      asc(impressions.rank),
      asc(sql`${impressions.id}`),
    );
  return rows.map((row) => ({ ...row }));
}
