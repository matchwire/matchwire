import { presignPersonAvatarUrls } from "./avatar.server";
import type { PeopleOption } from "./components/job-posting-editor";
import type { OrgMemberItem } from "./org.server";

/**
 * The people picker's roster (owners / interviewers): every non-evaluator
 * member, each carrying the chip's presigned display-raster URL from ONE
 * batch presign. Display rasters only, so a member's client-produced
 * original never reaches a colleague's picker; null = the initials chip.
 */
export async function peopleOptions(members: readonly OrgMemberItem[]): Promise<PeopleOption[]> {
  const roster = members.filter((member) => member.role !== "evaluator");
  const avatarUrls = await presignPersonAvatarUrls(roster.map((member) => member.personId));
  return roster.map((member) => ({
    personId: member.personId,
    name: member.name,
    avatarUrl: avatarUrls.get(member.personId) ?? null,
  }));
}
