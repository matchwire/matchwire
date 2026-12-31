import { type OrgMemberRole, orgMemberRoleSchema } from "@matchwire/schema";

/**
 * Client-side parser for the invite modal's `email,role` CSV. Pure — the
 * server's bulk choke re-validates every entry, so this layer's job is a
 * GOOD error surface: each refused line is reported with its number and
 * reason and EXCLUDED from the submission, never silently dropped or sent.
 */

export type InviteCsvErrorReason = "invalid_email" | "invalid_role" | "missing_role";

export interface InviteCsvResult {
  entries: { email: string; role: OrgMemberRole }[];
  errors: { line: number; raw: string; reason: InviteCsvErrorReason }[];
}

/** The pragmatic client-side email shape; the server's schema is the authority. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Parse CSV text. `roleByLabel` maps acceptable role spellings (the
 * locale's display labels AND the raw enum values — both are accepted per
 * the spec) to roles; matching is case-insensitive and trims whitespace. A
 * first line whose email cell is a recognizable header — the ASCII
 * defaults (`email` / `mail`) plus the caller's `headerCells` (the
 * locale's column label, so no copy is hard-coded here) — is skipped as a
 * header row.
 */
export function parseInviteCsv(
  text: string,
  roleByLabel: Record<string, OrgMemberRole>,
  headerCells: readonly string[] = [],
): InviteCsvResult {
  const lookup = new Map<string, OrgMemberRole>();
  for (const [label, role] of Object.entries(roleByLabel)) {
    lookup.set(label.trim().toLowerCase(), role);
  }
  for (const role of orgMemberRoleSchema.options) {
    lookup.set(role, role);
  }
  const entries: InviteCsvResult["entries"] = [];
  const errors: InviteCsvResult["errors"] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((rawLine, index) => {
    const raw = rawLine.trim();
    if (raw === "") return;
    const [emailCell = "", roleCell = "", ..._rest] = raw.split(",");
    const email = emailCell.trim();
    const roleToken = roleCell.trim().toLowerCase();
    if (
      index === 0 &&
      ["email", "mail", ...headerCells.map((cell) => cell.trim().toLowerCase())].includes(
        email.toLowerCase(),
      )
    ) {
      return; // Header row.
    }
    if (!EMAIL_PATTERN.test(email)) {
      errors.push({ line: index + 1, raw, reason: "invalid_email" });
      return;
    }
    if (roleToken === "") {
      errors.push({ line: index + 1, raw, reason: "missing_role" });
      return;
    }
    const role = lookup.get(roleToken);
    if (role === undefined) {
      errors.push({ line: index + 1, raw, reason: "invalid_role" });
      return;
    }
    entries.push({ email, role });
  });
  return { entries, errors };
}
