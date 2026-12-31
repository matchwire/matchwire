// The form of what an isolated reader of production errors hands out
// (ADR-0209 rules 3 and 4): one directory `issue-<queueIssue>-<baseSha>/`
// holding `verdict.json` and, for the verdict `fixed` alone, `fix.patch`. The
// stage that seals the pair and the model-free step that receives it both
// call `readErrorVerdict`, so there is one reading of the form. The pair is
// data from a process that read text a user of the product could have typed:
// every check is an exact match of the one form the sealing stage writes.
//
// `verdict.json` is exactly `serializeErrorVerdict(verdict)`: ten keys in a
// fixed order. Five of them are the facts the stage that started the reader
// was handed, and the agent writes none of them: the queue's repository and
// the number of the issue there that the error was filed as, the error's
// Sentry id, and the repository and commit the patch is made against. The
// reading, its limits, its refusal codes and the grammar of `fix.patch` are
// those of `update-verdict.mjs`.
//
// The verdicts are two. `fixed`: the copy differs, and the difference is
// `fix.patch`. `not-fixed`: the copy does not differ and there is no patch;
// an error the agent could not finish reading, could not repair, or whose
// cause is outside the copy is `not-fixed`, said in `reason`.
//
// Node built-ins and this package's own modules only.
import {
  isCommitId,
  isInstant,
  isPatch,
  isPositiveInteger,
  isReason,
  isRepository,
  readVerdictPair,
  serializeVerdict,
} from "./update-verdict.mjs";

export const ERROR_VERDICT_SCHEMA = "matchwire.error-verdict/1";
export const ERROR_VERDICTS = ["fixed", "not-fixed"];
/** The keys the stage that started the reader was handed, in the order they are written. */
export const ERROR_FACT_KEYS = [
  "queueRepository",
  "queueIssue",
  "sentryId",
  "repository",
  "baseSha",
];
/** The keys of `verdict.json`, in the order they are written. */
export const ERROR_VERDICT_KEYS = [
  "schema",
  ...ERROR_FACT_KEYS,
  "verdict",
  "reason",
  "patch",
  "producedAt",
];
/** A Sentry short id as the queue's filing step writes it: `PROJECT-1A2B`. */
const SENTRY_ID = /^(?=.{3,64}$)[A-Z0-9]+(?:-[A-Z0-9]+)+$/;

/** The form of each fact's value. */
export const ERROR_FACT_FORMS = {
  queueRepository: isRepository,
  queueIssue: isPositiveInteger,
  sentryId: (value) => typeof value === "string" && SENTRY_ID.test(value),
  repository: isRepository,
  baseSha: isCommitId,
};

/** The name of the directory a pair is handed out in. */
export const errorPairName = (queueIssue, baseSha) => `issue-${queueIssue}-${baseSha}`;

const ERROR_FORM = {
  keys: ERROR_VERDICT_KEYS,
  fields: {
    schema: (value) => value === ERROR_VERDICT_SCHEMA,
    ...ERROR_FACT_FORMS,
    verdict: (value) => ERROR_VERDICTS.includes(value),
    reason: isReason,
    patch: isPatch,
    producedAt: isInstant,
  },
  directoryPattern: "issue-<queueIssue>-<baseSha>",
  directoryName: (verdict) => errorPairName(verdict.queueIssue, verdict.baseSha),
};

/**
 * The bytes of `verdict.json` for a verdict object, as text: the ten keys in
 * their order, two-space indentation, one trailing line feed. It validates
 * nothing; `readErrorVerdict` is the check.
 */
export function serializeErrorVerdict(verdict) {
  return serializeVerdict(verdict, ERROR_VERDICT_KEYS);
}

/**
 * Reads the pair in `dir` and checks its whole form.
 *
 * @param {string} dir the directory `issue-<queueIssue>-<baseSha>`
 * @returns {{ ok: true, verdict: object, patchBytes: Buffer | null, patchPaths: string[] }
 *   | { ok: false, code: string, reason: string }}
 *   `verdict` is the parsed `verdict.json`. For `fixed`, `patchBytes` is
 *   `fix.patch` as read and `patchPaths` the paths it changes, in its order;
 *   for `not-fixed` they are `null` and `[]`. A refusal's `code` is one of the
 *   `REFUSAL_CODES` of `update-verdict.mjs` and its `reason` one line. An
 *   error while reading an open file (a failing disk) is thrown, not returned.
 */
export function readErrorVerdict(dir) {
  return readVerdictPair(dir, ERROR_FORM);
}
