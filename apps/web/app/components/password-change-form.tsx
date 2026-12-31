import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Form } from "react-router";
import { Button } from "./ui/button";
import { Field } from "./ui/field";
import { FormErrorSummary, type FormErrorSummaryItem } from "./ui/form-error-summary";
import { Input } from "./ui/input";
import { useFieldRefusal } from "./ui/use-field-refusal";

/**
 * The one password-change form both realms render: current + new, POSTed as
 * `intent=change-password`. By default it posts to the surrounding route's
 * action; the settings modal's security tabs inject a fetcher form and their
 * resource-route action instead. Both realms' settings tabs omit the confirm
 * retype (one experience); the forced first-password change on
 * `/org/onboarding` keeps it — there the terminal-printed initial password
 * is being replaced on an account that may have no reset-mail path, so the
 * retype is the one lockout guard.
 *
 * The empty check lives HERE, once for the three hosts (D-226): the form
 * wears `noValidate`, the submit looks at every field at once, each empty
 * one gets the catalog's sentence under it and the summary at the head of
 * the form lists them and takes focus (D-215 (a)). Only a submit with no
 * empty field reaches the host's `onSubmit` (an in-page save rail, which
 * owns the send from there). The action's own `field`-bound
 * refusal arrives through `refusal` beside `answer`, the object whose
 * identity marks the arrival (`actionData`, a fetcher's data).
 */

/** The form's fields in form order — the order an action names the first empty one. */
export const PASSWORD_CHANGE_FIELDS = [
  "currentPassword",
  "newPassword",
  "confirmPassword",
] as const;

export type PasswordChangeField = (typeof PASSWORD_CHANGE_FIELDS)[number];

export type PasswordChangeRefusal = { field: PasswordChangeField; error: string };

export function isPasswordChangeField(field: unknown): field is PasswordChangeField {
  return (PASSWORD_CHANGE_FIELDS as readonly unknown[]).includes(field);
}

const TEST_IDS: Record<PasswordChangeField, string> = {
  currentPassword: "security-password-current",
  newPassword: "security-password-new",
  confirmPassword: "security-password-confirm",
};

export function PasswordChangeForm({
  busy,
  sending = false,
  FormComponent = Form,
  action,
  onSubmit,
  confirmation = true,
  answer,
  refusal = null,
}: {
  busy: boolean;
  /** This form's own send is in flight: the pressed hand spins and keeps focus (§8). */
  sending?: boolean;
  /** A fetcher's `Form` for overlay hosts; defaults to the navigating Form. */
  FormComponent?: typeof Form;
  action?: string;
  /** An in-page save rail's `submitSave` for hosts that stay on the page. */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => boolean;
  /** Both settings tabs omit the repeated field; onboarding keeps its lockout guard. */
  confirmation?: boolean;
  /** The action's answer (`actionData`, a fetcher's data): its identity marks an arrival. */
  answer?: unknown;
  /** The action's `field`-bound refusal carried by `answer`, or null. */
  refusal?: PasswordChangeRefusal | null;
}) {
  const { t } = useTranslation("auth");
  const labels: Record<PasswordChangeField, string> = {
    currentPassword: t("field.currentPassword"),
    newPassword: t("field.newPassword"),
    confirmPassword: t("field.newPasswordConfirm"),
  };
  const refused = (field: PasswordChangeField): string | null =>
    refusal !== null && refusal.field === field ? refusal.error : null;
  const [currentError, setCurrentError] = useFieldRefusal(refused("currentPassword"), answer);
  const [newError, setNewError] = useFieldRefusal(refused("newPassword"), answer);
  const [confirmError, setConfirmError] = useFieldRefusal(refused("confirmPassword"), answer);
  const currentRef = useRef<HTMLInputElement>(null);
  const newRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  // The summary's items (D-215 (a)), one array per failure: the action's
  // field-bound refusal, built once per answer (its identity is the arrival
  // that takes focus), or the client's own list written on an empty submit.
  const itemsOf = (bound: PasswordChangeRefusal | null): ReadonlyArray<FormErrorSummaryItem> =>
    bound === null
      ? []
      : [{ label: labels[bound.field], message: bound.error, targetTestId: TEST_IDS[bound.field] }];
  const [summary, setSummary] = useState<{
    answer: unknown;
    items: ReadonlyArray<FormErrorSummaryItem>;
  }>(() => ({ answer, items: itemsOf(refusal) }));
  if (summary.answer !== answer) {
    setSummary({ answer, items: itemsOf(refusal) });
  }
  const refuseEmpty = (event: FormEvent<HTMLFormElement>) => {
    const items: FormErrorSummaryItem[] = [];
    const message = t("errors.passwordRequired");
    const checks: [PasswordChangeField, HTMLInputElement | null, (e: string | null) => void][] = [
      ["currentPassword", currentRef.current, setCurrentError],
      ["newPassword", newRef.current, setNewError],
    ];
    if (confirmation) checks.push(["confirmPassword", confirmRef.current, setConfirmError]);
    for (const [field, input, setError] of checks) {
      if ((input?.value ?? "") !== "") continue;
      setError(message);
      items.push({ label: labels[field], message, targetTestId: TEST_IDS[field] });
    }
    if (items.length > 0) {
      event.preventDefault();
      setSummary({ answer, items });
      return;
    }
    // The host's rail owns the send from here (a save rail dispatches by
    // itself and reports whether it did); the default Form posts otherwise.
    onSubmit?.(event);
  };
  return (
    <FormComponent
      method="post"
      action={action}
      className="mt-4 flex flex-col gap-3"
      noValidate
      onSubmit={refuseEmpty}
    >
      <input type="hidden" name="intent" value="change-password" />
      <FormErrorSummary items={summary.items} testId="security-password-error-summary" />
      <Field
        label={labels.currentPassword}
        required
        error={currentError}
        errorTestId="security-password-current-error"
      >
        <Input
          ref={currentRef}
          type="password"
          name="currentPassword"
          autoComplete="current-password"
          data-testid={TEST_IDS.currentPassword}
          onChange={() => setCurrentError(null)}
        />
      </Field>
      <Field
        label={labels.newPassword}
        hint={t("field.passwordHint")}
        required
        error={newError}
        errorTestId="security-password-new-error"
      >
        <Input
          ref={newRef}
          type="password"
          name="newPassword"
          autoComplete="new-password"
          data-testid={TEST_IDS.newPassword}
          onChange={() => setNewError(null)}
        />
      </Field>
      {confirmation ? (
        <Field
          label={labels.confirmPassword}
          required
          error={confirmError}
          errorTestId="security-password-confirm-error"
        >
          <Input
            ref={confirmRef}
            type="password"
            name="confirmPassword"
            autoComplete="new-password"
            data-testid={TEST_IDS.confirmPassword}
            onChange={() => setConfirmError(null)}
          />
        </Field>
      ) : null}
      <div>
        <Button
          type="submit"
          variant="solid"
          busy={sending}
          disabled={busy}
          data-testid="security-password-change"
        >
          {t("security.passwordChange")}
        </Button>
      </div>
    </FormComponent>
  );
}
