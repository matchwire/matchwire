import { STRING_SHORT_MAX_LENGTH } from "@matchwire/schema";

/**
 * The longest `q` a suggestion route searches (ADR-0153 SHORT tier). The
 * routes refuse a longer one with a 400, which is the server's settled
 * answer and so the page's boundary; the field that reads them
 * (`TermCombobox`) never asks with a longer text, so the two read this one
 * number and cannot drift apart.
 */
export const SUGGESTION_QUERY_MAX_LENGTH = STRING_SHORT_MAX_LENGTH;
