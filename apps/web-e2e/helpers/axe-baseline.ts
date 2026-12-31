import type { VrtViewport } from "./vrt-projects.ts";

export const AXE_IMPACTS = ["minor", "moderate", "serious", "critical"] as const;
export type AxeImpact = (typeof AXE_IMPACTS)[number];

// The ledger's viewport vocabulary: the two the axe lane scans. The type is
// derived from the list so a VRT-only viewport (tablet) can neither
// be keyed in a finding nor named in a target's `viewports`.
export const AXE_VIEWPORTS = ["desktop", "mobile"] as const satisfies readonly VrtViewport[];
export type AxeViewport = (typeof AXE_VIEWPORTS)[number];

/**
 * The VRT projects the axe lane renders in: the shared inventory narrowed to
 * the viewports the ledger's vocabulary knows (desktop and mobile). The
 * visual lane's tablet projects are not scanned — the ledger has no
 * word for them, so a finding there could be neither keyed nor tracked.
 */
export function axeProjects<T extends { readonly viewport: VrtViewport }>(
  projects: readonly T[],
): T[] {
  return projects.filter((project) =>
    (AXE_VIEWPORTS as readonly VrtViewport[]).includes(project.viewport),
  );
}

export interface AxeFinding {
  scan: string;
  theme: "light" | "dark";
  // A finding is keyed by the viewport it was seen in: one seen only at
  // mobile width is not a desktop finding gone stale.
  viewport: AxeViewport;
  impact: AxeImpact;
  rule: string;
  target: string;
}

export interface AxeBaselineFinding extends AxeFinding {
  issue: string;
}

const ISSUE_ID = /^#[1-9]\d*$/;

function findingKey(finding: AxeFinding): string {
  return [
    finding.scan,
    finding.theme,
    finding.viewport,
    finding.impact,
    finding.rule,
    finding.target,
  ].join("\u0000");
}

function isImpact(value: unknown): value is AxeImpact {
  return typeof value === "string" && AXE_IMPACTS.includes(value as AxeImpact);
}

/** Whether a value names a viewport the axe lane scans (and the ledger can key). */
export function isAxeViewport(value: unknown): value is AxeViewport {
  return typeof value === "string" && (AXE_VIEWPORTS as readonly string[]).includes(value);
}

function parseFinding(line: string, index: number, validScans: ReadonlySet<string>) {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`axe baseline line ${index + 1}: invalid JSON`);
  }
  if (!value || typeof value !== "object") {
    throw new Error(`axe baseline line ${index + 1}: finding must be an object`);
  }

  const candidate = value as Record<string, unknown>;
  const allowed = ["impact", "issue", "rule", "scan", "target", "theme", "viewport"];
  const unexpected = Object.keys(candidate).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) {
    throw new Error(`axe baseline line ${index + 1}: unknown fields ${unexpected.join(", ")}`);
  }
  if (
    typeof candidate.scan !== "string" ||
    !validScans.has(candidate.scan) ||
    (candidate.theme !== "light" && candidate.theme !== "dark") ||
    !isAxeViewport(candidate.viewport) ||
    !isImpact(candidate.impact) ||
    typeof candidate.rule !== "string" ||
    candidate.rule.length === 0 ||
    typeof candidate.target !== "string" ||
    candidate.target.length === 0 ||
    typeof candidate.issue !== "string" ||
    !ISSUE_ID.test(candidate.issue)
  ) {
    throw new Error(
      `axe baseline line ${index + 1}: require live scan, light/dark, desktop/mobile, impact, rule, target, and #<n> issue`,
    );
  }

  const finding: AxeBaselineFinding = {
    scan: candidate.scan,
    theme: candidate.theme,
    viewport: candidate.viewport,
    impact: candidate.impact,
    rule: candidate.rule,
    target: candidate.target,
    issue: candidate.issue,
  };
  return finding;
}

/** Parse the reviewable ledger: one complete finding per non-comment line. */
export function parseAxeBaseline(
  source: string,
  validScans: ReadonlySet<string>,
): AxeBaselineFinding[] {
  const findings: AxeBaselineFinding[] = [];
  const keys = new Set<string>();

  for (const [index, rawLine] of source.split("\n").entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const finding = parseFinding(line, index, validScans);
    const key = findingKey(finding);
    if (keys.has(key)) {
      throw new Error(`axe baseline line ${index + 1}: duplicate finding`);
    }
    keys.add(key);
    findings.push(finding);
  }

  return findings;
}

export function renderAxeBaseline(findings: readonly AxeBaselineFinding[]): string {
  return findings
    .map((finding) =>
      JSON.stringify({
        scan: finding.scan,
        theme: finding.theme,
        viewport: finding.viewport,
        impact: finding.impact,
        rule: finding.rule,
        target: finding.target,
        issue: finding.issue,
      }),
    )
    .join("\n");
}

export function compareAxeFindings(
  actual: readonly AxeFinding[],
  baseline: readonly AxeBaselineFinding[],
): { newFindings: AxeFinding[]; staleFindings: AxeBaselineFinding[] } {
  const actualKeys = new Set(actual.map(findingKey));
  const baselineKeys = new Set(baseline.map(findingKey));
  return {
    newFindings: actual.filter((finding) => !baselineKeys.has(findingKey(finding))),
    staleFindings: baseline.filter((finding) => !actualKeys.has(findingKey(finding))),
  };
}

/** A committed baseline may only remove findings; additions need a fresh fix, not debt. */
export function addedBaselineFindings(
  current: readonly AxeBaselineFinding[],
  base: readonly AxeBaselineFinding[],
): AxeBaselineFinding[] {
  const baseKeys = new Set(base.map(findingKey));
  return current.filter((finding) => !baseKeys.has(findingKey(finding)));
}

/** Pin scan identity independently of finding count, including an empty baseline. */
export function missingInventoryTargets(
  current: ReadonlySet<string>,
  expected: readonly string[],
): string[] {
  return expected.filter((target) => !current.has(target));
}

export function unpinnedInventoryTargets(
  current: ReadonlySet<string>,
  expected: readonly string[],
): string[] {
  const expectedTargets = new Set(expected);
  return [...current].filter((target) => !expectedTargets.has(target)).sort();
}

/**
 * Every disagreement between the faces that narrow their scan to some
 * viewports and the guard's pin of them, one line each, sorted. A face whose
 * `viewports` list is not pinned, a pinned face that scans everything, and a
 * pinned list that differs are all drift: a narrowing shrinks the scan the id
 * pin says is running, so it is reviewed the same way the id is.
 */
export function narrowedInventoryDrift(
  current: readonly { id: string; viewports: readonly string[] | null }[],
  expected: Readonly<Record<string, readonly string[]>>,
): string[] {
  const drift: string[] = [];
  const seen = new Set<string>();
  for (const target of current) {
    const pinned = expected[target.id];
    if (target.viewports === null) {
      if (pinned !== undefined)
        drift.push(`${target.id}: pinned as narrowed but scans every viewport`);
      continue;
    }
    seen.add(target.id);
    if (pinned === undefined) {
      drift.push(`${target.id}: narrowed to [${target.viewports.join(", ")}] without a pin`);
    } else if (pinned.join("\u0000") !== target.viewports.join("\u0000")) {
      drift.push(
        `${target.id}: narrowed to [${target.viewports.join(", ")}] but pinned as [${pinned.join(", ")}]`,
      );
    }
  }
  for (const id of Object.keys(expected)) {
    if (!seen.has(id) && !current.some((target) => target.id === id)) {
      drift.push(`${id}: pinned as narrowed but not in the inventory`);
    }
  }
  return drift.sort();
}

/**
 * Every id declared more than once, ascending, each named once. The scan
 * (`tests/axe/pages.axe.spec.ts`) walks the inventory in full, so a duplicated
 * id is two tests under one name — and a set-based pin cannot see it, which is
 * why this takes the ids as the LIST the reader returned.
 */
export function duplicateInventoryTargets(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates].sort();
}
