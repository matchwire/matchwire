import { useTranslation } from "react-i18next";
import type { EvaluationRequestFormData } from "../evaluation-requests.server";
import { Field } from "./ui/field";
import { Select } from "./ui/select";

/**
 * Shared evaluation-request fields: evaluator from `listOrgMembers` and job
 * from `listJobPostingSelectors` including drafts. Routes
 * own candidate selection and the surrounding form, whether pool checkboxes or
 * a detail-page hidden input. Every form posts to `requestEvaluation`.
 */

export interface EvaluationRequestFormOptions extends EvaluationRequestFormData {
  /** Preselect this job (the room's `?job=` context); absent = placeholder. */
  defaultJobId?: string;
}

export function EvaluationRequestFormFields({
  members,
  jobs,
  defaultJobId,
}: EvaluationRequestFormOptions) {
  const { t } = useTranslation("evaluationRequests");
  return (
    <>
      <Field label={t("form.evaluatorLabel")}>
        <Select name="evaluatorPersonId" defaultValue="" data-testid="request-evaluator-select">
          <option value="">{t("form.evaluatorPlaceholder")}</option>
          {members.map((member) => (
            <option key={member.personId} value={member.personId}>
              {member.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t("form.jobLabel")}>
        <Select name="jobId" defaultValue={defaultJobId ?? ""} data-testid="request-job-select">
          <option value="">{t("form.jobPlaceholder")}</option>
          {jobs.map((job) => (
            <option key={job.jobId} value={job.jobId}>
              {job.title}
            </option>
          ))}
        </Select>
      </Field>
      <p className="m-0 text-fg-faint text-sub">{t("form.hint")}</p>
    </>
  );
}
