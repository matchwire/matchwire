import type { AnonymousProfileReturn } from "@matchwire/edition";
import type { AnonymousCandidateProfile } from "@matchwire/schema";

export type ReturnedProfile =
  | Pick<Extract<AnonymousProfileReturn, { personToken: string }>, "surface" | "personToken">
  | { surface: "get_evaluation_request_candidate"; personId: string };

/** Versions and job preferences alone do not describe a candidate's history. */
export function hasProfileBody(profile: AnonymousCandidateProfile): boolean {
  return [
    profile.work,
    profile.education,
    profile.skills,
    profile.languages,
    profile.certificates,
    profile.awards,
    profile.publications,
    profile.projects,
    profile.volunteer,
    profile.interests,
  ].some((entries) => entries?.length);
}
