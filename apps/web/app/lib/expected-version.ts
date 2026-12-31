/**
 * Zero means the editor saw no document. Reject malformed or unsafe versions as invalid
 * submissions so they cannot be mistaken for concurrent edits.
 */
export function parseExpectedVersion(raw: FormDataEntryValue | null): number | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const version = Number(raw);
  return Number.isSafeInteger(version) ? version : null;
}
