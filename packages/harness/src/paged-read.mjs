// The paging rule for the GitHub list endpoints that answer with a `total_count`
// ENVELOPE, `commits/{sha}/check-runs` among them, declared once for its callers
// (docs/decisions/0007, 0150).
//
// What the envelope buys, and why the loop is worth a module of its own: these
// payloads carry the server's OWN count of the matching rows, so a read that
// ended early is not a judgement call but an identity that either holds or does
// not. The merge gate and the whole-stack merge driver spelled that identity
// apart, verbatim, and only ONE of the two spellings was under test — deleting
// the driver's copy left every script test green. That is the failure class of
// the OPEN LIST — an early-ended read taken for a complete one — arriving at
// the endpoint whose own count makes it detectable, on the side nothing was
// watching. One loop gives both ends the same check.
//
// This module DECIDES nothing: it throws, and the terminal verb stays in the
// caller's own file — the gate maps the throw onto its skip wording and exits,
// the merge driver's `catch` records a read failure and repaints nothing. That
// split is deliberate rather than incidental. A failure CALLBACK would move the
// gate's skip sentences, which its own tests pin verbatim, out of the file whose
// judgement they narrate, and would buy nothing: `throw` is the general form and
// `skip` is `catch` plus `exit`.
//
// The open-pull-request list is NOT here and must not move here, and the reason
// is the same one that puts these endpoints together. It answers with a bare
// array and no count, so it has no identity to check at all: what bounds it is
// its page cap alone, and a read that ENDS at the cap cannot be told from one the
// cap cut short. That makes its cap a rule and this one a mere bound on how many
// requests are spent reaching a number the API supplies. Binding the two to one
// constant would share the word and not the rule. The open list's lives with the
// watcher's in `stack-hold.mjs`, whose own docblock states this split
// from the other side.

/**
 * Rows one page asks for — the maximum these endpoints allow, so the page count
 * below is spent as slowly as possible.
 */
export const PER_PAGE = 100;

/**
 * Pages one read spends before it stops asking. Reaching it is not an answer:
 * the identity below still has to hold, and on these endpoints a read that
 * stopped at the cap short of `total_count` is a partial read like any other.
 */
export const MAX_PAGES = 20;

/**
 * The message each reason carries. Diagnostic only — it names the payload KEY,
 * while a caller that prints a reason to a human spells its own endpoint label
 * (`check-runs` is `check_runs`), so this text is never the caller's sentence.
 */
function messageFor(reason, key, fetched, totalCount) {
  if (reason === "partial") return `fetched ${fetched} ${key}, API total_count=${totalCount}`;
  if (reason === "malformed") return `malformed ${key} payload`;
  return `${key} query error`;
}

/**
 * The one error `readPagedEnvelope` throws, carrying WHICH of the three ways a
 * read fails — the callers say different things about a query that never
 * answered and a read that answered short, and a caller matching on message
 * text would be back to spelling this rule twice.
 */
export class PagedReadError extends Error {
  /**
   * @param {"query" | "malformed" | "partial"} reason Why the read failed:
   *   `query` — the injected request threw; `malformed` — the payload is not the
   *   envelope this rule reads; `partial` — the rows never reached the count the
   *   API itself supplied.
   * @param {{key: string, fetched?: number, totalCount?: number, cause?: unknown}} detail
   *   `fetched` and `totalCount` are carried for `partial`, which is the only
   *   reason whose numbers a caller reports.
   */
  constructor(reason, { key, fetched, totalCount, cause } = {}) {
    super(messageFor(reason, key, fetched, totalCount), { cause });
    this.name = "PagedReadError";
    this.reason = reason;
    this.key = key;
    this.fetched = fetched;
    this.totalCount = totalCount;
  }
}

/**
 * Every row of one `total_count` envelope endpoint, or a throw.
 *
 * Fail-closed at each step: an unreadable page, a payload that is not
 * this envelope, and a row set short of the count the API named all end the read
 * with an error rather than with the rows in hand.
 *
 * `total_count` is taken from the FIRST page and not refreshed, so a count that
 * moves mid-read cannot walk the target along with the rows.
 *
 * @param {(url: string) => unknown} api One request, parsed. Injected because
 *   the callers reach GitHub differently.
 * @param {string} base Path up to the query, ending in `?` or `&`.
 * @param {string} key The payload property holding the rows.
 * @param {number} [maxRows] Reject an oversized search before fetching truncated pages.
 * @returns {unknown[]} The rows, exactly `total_count` of them.
 * @throws {PagedReadError}
 */
export function readPagedEnvelope(api, base, key, maxRows = Infinity) {
  let rows = [];
  let totalCount;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    let payload;
    try {
      payload = api(`${base}per_page=${PER_PAGE}&page=${page}`);
    } catch (cause) {
      throw new PagedReadError("query", { key, cause });
    }
    if (typeof payload?.total_count !== "number" || !Array.isArray(payload[key])) {
      throw new PagedReadError("malformed", { key });
    }
    totalCount ??= payload.total_count;
    if (totalCount > maxRows) {
      throw new PagedReadError("partial", { key, fetched: 0, totalCount });
    }
    rows = rows.concat(payload[key]);
    if (payload[key].length === 0 || rows.length >= totalCount) break;
  }
  if (rows.length !== totalCount) {
    throw new PagedReadError("partial", { key, fetched: rows.length, totalCount });
  }
  return rows;
}
