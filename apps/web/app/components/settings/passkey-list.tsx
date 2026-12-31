import { useTranslation } from "react-i18next";
import type { Form } from "react-router";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { formatZonedDateTime } from "../../lib/zoned-time";
import { Button } from "../ui/button";
import { Confirm } from "../ui/confirm";

/**
 * The registered passkeys, shared by the candidate and the staff security
 * tabs — both realms read the same row, the way the connected AIs do. Nobody
 * names a passkey on a screen, so the rows of one person usually carry the
 * same name; what tells them apart is when each was registered. A row is the
 * stored name, the registration date and time beneath it in the small faint
 * scale — in the zone of the device looking at it, year included — and the
 * delete verb at the right end, centred against however many lines the left
 * column takes. A row whose registration time is unknown draws the name
 * alone: no sentence is made of a fact nobody holds.
 *
 * Deleting confirms in place. A deleted passkey cannot be put back — the key
 * lives on the device — so pressing the verb only opens the question on the
 * row's next line at the row's full width, and nothing is sent until the
 * person confirms. The vessel's Escape peel and tab-leave disarm own the
 * open question's lifecycle.
 */

export interface PasskeyView {
  id: string;
  name: string | null;
  createdAt: string | null;
}

export function PasskeyList({
  passkeys,
  action,
  busy,
  sendingId = null,
  FormComponent,
}: {
  passkeys: ReadonlyArray<PasskeyView>;
  action: string;
  busy: boolean;
  /** The row whose delete is in flight: only its confirming hand spins (§8). */
  sendingId?: string | null;
  /** The tab's one latest-wins fetcher form: its answer draws the tab's bands. */
  FormComponent: typeof Form;
}) {
  const { t, i18n } = useTranslation("auth");
  const timeZone = useDeviceTimeZone();
  // A stored time that does not read as an instant is a time nobody holds.
  const registeredAt = (createdAt: string | null): Date | null => {
    if (createdAt === null) return null;
    const instant = new Date(createdAt);
    return Number.isNaN(instant.getTime()) ? null : instant;
  };
  return (
    <ul className="flex list-none flex-col gap-2 p-0" data-testid="passkey-list">
      {passkeys.map((entry) => {
        const registered = registeredAt(entry.createdAt);
        return (
          <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1">
              {/* A stored name of any length — nobody types one on a screen — breaks inside its own box. */}
              <span
                className="wrap-anywhere block text-body"
                data-testid={`passkey-name-${entry.id}`}
              >
                {entry.name?.trim() || t("security.passkeyUnnamed")}
              </span>
              {registered !== null ? (
                <span
                  className="block text-fg-faint text-sub"
                  data-testid={`passkey-registered-${entry.id}`}
                >
                  {t("security.passkeyRegisteredAt", {
                    date: formatZonedDateTime(registered, timeZone, i18n.language),
                  })}
                </span>
              ) : null}
            </span>
            <Confirm
              className="w-full"
              variant="danger"
              trigger={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid={`passkey-delete-${entry.id}`}
                >
                  {t("security.passkeyDelete")}
                </Button>
              }
              question={t("security.passkeyDeleteQuestion")}
            >
              <FormComponent method="post" action={action} className="inline-flex">
                <input type="hidden" name="intent" value="delete-passkey" />
                <input type="hidden" name="id" value={entry.id} />
                <Button
                  type="submit"
                  size="sm"
                  variant="danger"
                  busy={sendingId === entry.id}
                  disabled={busy}
                  data-testid={`passkey-delete-confirm-${entry.id}`}
                >
                  {t("security.passkeyDeleteConfirm")}
                </Button>
              </FormComponent>
            </Confirm>
          </li>
        );
      })}
    </ul>
  );
}
