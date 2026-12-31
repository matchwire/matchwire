export interface IrMetrics {
  hitRate: number;
  precision: number;
  recall: number;
  reciprocalRank: number;
  ndcg: number;
}

function zeroMetrics(): IrMetrics {
  return { hitRate: 0, precision: 0, recall: 0, reciprocalRank: 0, ndcg: 0 };
}

function dcgAtK(retrieved: string[], relevant: Set<string>, k: number): number {
  let sum = 0;
  const limit = Math.min(k, retrieved.length);
  for (let i = 0; i < limit; i++) {
    const id = retrieved[i];
    if (id !== undefined && relevant.has(id)) {
      sum += 1 / Math.log2(i + 2);
    }
  }
  return sum;
}

/**
 * IR metrics for one ranked result list vs. the relevant set. `retrieved` is the
 * ranked id list; `relevantIds` the ground-truth matches. NDCG normalizes against
 * the ideal ranking; an empty relevant set yields all zeros.
 */
export function evaluateRanking(retrieved: string[], relevantIds: string[], k = 10): IrMetrics {
  const relevant = new Set(relevantIds);
  if (relevant.size === 0) return zeroMetrics();

  const topK = retrieved.slice(0, k);
  const hitCount = topK.filter((id) => relevant.has(id)).length;

  let reciprocalRank = 0;
  for (let i = 0; i < retrieved.length; i++) {
    const id = retrieved[i];
    if (id !== undefined && relevant.has(id)) {
      reciprocalRank = 1 / (i + 1);
      break;
    }
  }

  const idealDcg = dcgAtK([...relevant], relevant, k);

  return {
    hitRate: hitCount > 0 ? 1 : 0,
    precision: topK.length > 0 ? hitCount / topK.length : 0,
    recall: hitCount / relevant.size,
    reciprocalRank,
    ndcg: idealDcg > 0 ? dcgAtK(retrieved, relevant, k) / idealDcg : 0,
  };
}

/** Average IR metrics across many ranked lists (the dataset score). */
export function aggregateMetrics(perCase: IrMetrics[]): IrMetrics {
  if (perCase.length === 0) return zeroMetrics();
  const total = perCase.reduce<IrMetrics>(
    (acc, caseMetrics) => ({
      hitRate: acc.hitRate + caseMetrics.hitRate,
      precision: acc.precision + caseMetrics.precision,
      recall: acc.recall + caseMetrics.recall,
      reciprocalRank: acc.reciprocalRank + caseMetrics.reciprocalRank,
      ndcg: acc.ndcg + caseMetrics.ndcg,
    }),
    zeroMetrics(),
  );
  const caseCount = perCase.length;
  return {
    hitRate: total.hitRate / caseCount,
    precision: total.precision / caseCount,
    recall: total.recall / caseCount,
    reciprocalRank: total.reciprocalRank / caseCount,
    ndcg: total.ndcg / caseCount,
  };
}
