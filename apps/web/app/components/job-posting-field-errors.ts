export type JobPostingFieldError = { path: string; message: string };

const EXACT_TARGETS = {
  title: "title",
  description: "description",
  employmentType: "employmentType",
  sideJobAcceptance: "sideJobAcceptance",
  "sideJobAcceptance.detail": "sideJobAcceptance",
  "hiringOrganization.address": "hiringOrganizationAddress",
  contact: "contactPhone",
  "contact.phone": "contactPhone",
  "contact.email": "contactEmail",
  "contact.note": "contactNote",
  jobLocation: "jobLocation",
  jobLocations: "jobLocation",
  occupations: "occupations",
  officeFrequency: "officeFrequency",
  applicantLocation: "applicantLocation",
  baseSalary: "baseSalary",
  "baseSalary.currency": "salaryCurrency",
  "baseSalary.min": "salaryMin",
  "baseSalary.max": "salaryMax",
  "baseSalary.unit": "salaryUnit",
  skills: "skills",
  skillRequirements: "skills",
  languageRequirements: "languageRequirements",
  educationRequirement: "educationRequirement",
  "educationRequirement.minLevel": "educationRequirement",
  "educationRequirement.detail": "educationRequirement",
  certificationRequirements: "certificationRequirements",
  materialRequirements: "materials",
  "laborConditions.placeOfWork": "placeOfWork",
  "laborConditions.placeOfWorkChangeScope": "placeOfWorkChangeScope",
  "laborConditions.workScopeChange": "workScopeChange",
  "laborConditions.contractPeriod": "contractType",
  "laborConditions.contractPeriod.type": "contractType",
  "laborConditions.contractPeriod.endDate": "contractEndDate",
  "laborConditions.contractPeriod.renewalCriteria": "renewalCriteria",
  "laborConditions.probation": "probation",
  "laborConditions.probation.exists": "probation",
  "laborConditions.probation.detail": "probationDetail",
  "laborConditions.workingHours": "workingHours",
  "laborConditions.workingHours.start": "workStart",
  "laborConditions.workingHours.end": "workEnd",
  "laborConditions.workingHours.breakMinutes": "breakMinutes",
  "laborConditions.workingHours.overtime": "overtime",
  "laborConditions.workingHours.holidays": "holidays",
  "laborConditions.socialInsurance": "socialInsurance",
  "laborConditions.smokingPolicy": "smokingMeasures",
  "laborConditions.smokingPolicy.measures": "smokingMeasures",
  "laborConditions.smokingPolicy.note": "smokingNote",
} as const;

export type JobPostingErrorTarget = (typeof EXACT_TARGETS)[keyof typeof EXACT_TARGETS];

const ARRAY_TARGETS = {
  jobLocations: "jobLocation",
  occupations: "occupations",
  officeFrequency: "officeFrequency",
  applicantLocation: "applicantLocation",
  skills: "skills",
  skillRequirements: "skills",
  languageRequirements: "languageRequirements",
  certificationRequirements: "certificationRequirements",
  materialRequirements: "materials",
  "laborConditions.socialInsurance": "socialInsurance",
} as const satisfies Record<string, JobPostingErrorTarget>;

/** Unknown, server-owned, and widgetless paths have no seat: no inline slot, and a nameless line in the summary. */
export function jobPostingErrorTarget(path: string): JobPostingErrorTarget | null {
  const exact = EXACT_TARGETS[path as keyof typeof EXACT_TARGETS];
  if (exact !== undefined) return exact;
  for (const [prefix, target] of Object.entries(ARRAY_TARGETS)) {
    if (path.startsWith(`${prefix}.`)) return target;
  }
  return null;
}

/**
 * The inline placement: one message per drawn target. The editor no longer
 * shows `residual` on its own (every refusal is named by
 * `jobPostingErrorSummaryItems`); it stays as the measured set of refusals
 * that found no inline slot.
 */
export function splitJobPostingFieldErrors(
  fieldErrors: ReadonlyArray<JobPostingFieldError>,
  drawnTargets: ReadonlySet<JobPostingErrorTarget>,
) {
  const inline = new Map<JobPostingErrorTarget, string>();
  const residual: JobPostingFieldError[] = [];
  const residualMessages = new Set<string>();

  for (const fieldError of fieldErrors) {
    const target = jobPostingErrorTarget(fieldError.path);
    if (target !== null && drawnTargets.has(target)) {
      if (!inline.has(target)) inline.set(target, fieldError.message);
    } else if (!residualMessages.has(fieldError.message)) {
      residualMessages.add(fieldError.message);
      residual.push(fieldError);
    }
  }
  return { fieldErrorOf: (target: JobPostingErrorTarget) => inline.get(target), residual };
}

/**
 * Where each target sits on the editor, for the form-level summary (D-215):
 * the `jobs` catalog key of the field's visible name and the `data-testid`
 * the summary's link jumps to. A composite widget (chips, a picker, a list)
 * names its root; the summary enters it at the first control. A section-wide
 * refusal (the salary band, the skills section, the materials list) wears
 * the section's name and lands on the section's first control.
 */
export const JOB_POSTING_TARGET_SEATS: Record<
  JobPostingErrorTarget,
  { label: string; testId: string }
> = {
  title: { label: "editor.field.title", testId: "posting-title" },
  description: { label: "editor.field.description", testId: "md-editor-textarea" },
  employmentType: { label: "editor.field.employmentType", testId: "posting-employment-type" },
  sideJobAcceptance: {
    label: "editor.field.sideJobAcceptance",
    testId: "posting-side-job-acceptance",
  },
  hiringOrganizationAddress: {
    label: "editor.field.hiringOrganizationAddress",
    testId: "posting-hiring-organization-address",
  },
  contactPhone: { label: "editor.field.contactPhone", testId: "posting-contact-phone" },
  contactEmail: { label: "editor.field.contactEmail", testId: "posting-contact-email" },
  contactNote: { label: "editor.field.contactNote", testId: "posting-contact-note" },
  jobLocation: { label: "editor.field.jobLocation", testId: "posting-job-locations" },
  occupations: { label: "editor.field.occupations", testId: "posting-occupations" },
  officeFrequency: { label: "brief.officeFrequencyLabel", testId: "posting-office-frequency" },
  applicantLocation: {
    label: "editor.field.applicantLocation",
    testId: "posting-applicant-location",
  },
  baseSalary: { label: "editor.section.salary", testId: "posting-salary-currency" },
  salaryCurrency: { label: "editor.field.salaryCurrency", testId: "posting-salary-currency" },
  salaryMin: { label: "editor.field.salaryMin", testId: "posting-salary-min" },
  salaryMax: { label: "editor.field.salaryMax", testId: "posting-salary-max" },
  salaryUnit: { label: "editor.field.salaryUnit", testId: "posting-salary-unit" },
  skills: { label: "brief.section.skills", testId: "posting-skills-required" },
  languageRequirements: {
    label: "editor.requirements.language.label",
    testId: "posting-language-requirements",
  },
  educationRequirement: {
    label: "editor.requirements.education.label",
    testId: "posting-education-level",
  },
  certificationRequirements: {
    label: "editor.requirements.certification.label",
    testId: "posting-certifications",
  },
  materials: { label: "editor.section.materials", testId: "posting-materials" },
  placeOfWork: { label: "editor.field.placeOfWork", testId: "posting-place-of-work" },
  placeOfWorkChangeScope: {
    label: "editor.field.placeOfWorkChangeScope",
    testId: "posting-place-of-work-change-scope",
  },
  workScopeChange: { label: "editor.field.workScopeChange", testId: "posting-work-scope-change" },
  contractType: { label: "editor.field.contractType", testId: "posting-contract-type" },
  contractEndDate: { label: "editor.field.contractEndDate", testId: "posting-contract-end-date" },
  renewalCriteria: { label: "editor.field.renewalCriteria", testId: "posting-renewal-criteria" },
  probation: { label: "editor.field.probation", testId: "posting-probation" },
  probationDetail: { label: "editor.field.probationDetail", testId: "posting-probation-detail" },
  workingHours: { label: "editor.hasWorkingHours", testId: "posting-has-working-hours" },
  workStart: { label: "editor.field.workStart", testId: "posting-work-start" },
  workEnd: { label: "editor.field.workEnd", testId: "posting-work-end" },
  breakMinutes: { label: "editor.field.breakMinutes", testId: "posting-break-minutes" },
  overtime: { label: "editor.overtime", testId: "posting-overtime" },
  holidays: { label: "editor.field.holidays", testId: "posting-holidays" },
  socialInsurance: { label: "editor.section.insurance", testId: "posting-social-insurance" },
  smokingMeasures: { label: "editor.field.smokingMeasures", testId: "posting-smoking-measures" },
  smokingNote: { label: "editor.field.smokingNote", testId: "posting-smoking-note" },
};

export type JobPostingErrorSummaryItem = {
  label?: string;
  message: string;
  targetTestId?: string;
};

/**
 * Every refusal for the summary (D-215): a known path wears its field's name
 * and the link to its seat; an unknown path keeps the message alone. An
 * exact repeat (same name, same message) collapses to one line — two targets
 * that share a seat (the salary band and its currency) keep their own lines
 * because their names differ.
 */
export function jobPostingErrorSummaryItems(
  fieldErrors: ReadonlyArray<JobPostingFieldError>,
  labelOf: (key: string) => string,
): JobPostingErrorSummaryItem[] {
  const items: JobPostingErrorSummaryItem[] = [];
  const seen = new Set<string>();
  for (const fieldError of fieldErrors) {
    const target = jobPostingErrorTarget(fieldError.path);
    const seat = target === null ? undefined : JOB_POSTING_TARGET_SEATS[target];
    const key = `${seat?.label ?? ""}\u0000${fieldError.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(
      seat === undefined
        ? { message: fieldError.message }
        : { label: labelOf(seat.label), message: fieldError.message, targetTestId: seat.testId },
    );
  }
  return items;
}
