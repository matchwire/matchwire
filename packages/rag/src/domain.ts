/**
 * Domain enhancement seam (ADR-0023). Pure chunk-and-embed under-serves
 * HR matching; the full approach is structured extraction + a skill taxonomy +
 * a shared embedding space, deferred to Phase 3. Shipped now: the extraction
 * *contract* and a seed skill-taxonomy primitive usable for query expansion.
 */

/** Fields a structured extractor pulls from a resume or job (the target schema). */
export interface StructuredProfile {
  /** Canonical skill names (see {@link normalizeSkill}). */
  skills: string[];
  certifications: string[];
  yearsOfExperience?: number;
  location?: string;
  /**
   * Floor of the salary range, in JPY, annual by definition. Caveat:
   * the canonical salary unit is now an enum (YEAR/MONTH/HOUR); this facet
   * performs no unit normalization — mixed-unit comparison stays out of scope
   * until a normalization decision.
   */
  salaryFloorJpy?: number;
}

/**
 * Extract a {@link StructuredProfile} from free text. Implementations (LLM/NER →
 * Postgres structured columns) are deferred to Phase 3; this interface is the
 * seam they slot into.
 */
export interface StructuredExtractor {
  extract(text: string): Promise<StructuredProfile>;
}

interface TaxonomyEntry {
  /** Canonical skill id. */
  canonical: string;
  /** Surface forms that normalize to `canonical`. */
  aliases: string[];
  /** Skills to expand a query to (e.g. python → django, fastapi). */
  related: string[];
}

/**
 * Seed skill taxonomy — a small, hand-curated placeholder until the deferred
 * taxonomy ingestion (ADR-0023) lands. The canonical source for that day is
 * decided: ESCO, with O*NET as an auxiliary bridge, Lightcast a permanent
 * license no-go, and Japanese labels self-built (ADR-0102). Lowercase keys.
 */
const SKILL_TAXONOMY: TaxonomyEntry[] = [
  { canonical: "python", aliases: ["py"], related: ["django", "fastapi", "flask"] },
  { canonical: "typescript", aliases: ["ts"], related: ["javascript", "node.js"] },
  { canonical: "javascript", aliases: ["js"], related: ["node.js", "typescript"] },
  { canonical: "postgresql", aliases: ["postgres", "psql"], related: ["sql"] },
  { canonical: "react", aliases: ["react.js", "reactjs"], related: ["next.js"] },
  { canonical: "kubernetes", aliases: ["k8s"], related: ["docker", "helm"] },
];

/**
 * Canonicalize a raw skill string: trim, lowercase, and map known aliases to
 * their canonical id. Unknown skills pass through (trimmed + lowercased).
 */
export function normalizeSkill(raw: string): string {
  const key = raw.trim().toLowerCase();
  const entry = SKILL_TAXONOMY.find((e) => e.canonical === key || e.aliases.includes(key));
  return entry ? entry.canonical : key;
}

/**
 * Expand a skill to its canonical form plus related skills for query expansion, so "three years of Python"
 * also matches Django/FastAPI roles. Returns a deduplicated list led by the canonical form; an unknown skill
 * yields just itself.
 */
export function expandSkill(raw: string): string[] {
  const canonical = normalizeSkill(raw);
  const entry = SKILL_TAXONOMY.find((e) => e.canonical === canonical);
  return entry ? [...new Set([canonical, ...entry.related])] : [canonical];
}
