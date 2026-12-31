import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { isTransportFailed } from "../../lib/transport-failure";
import {
  type DeliveryEndpointRegistrant,
  type DeliveryEndpointState,
  deliveryEndpointRegistrantLine,
  deliveryEndpointStateLabel,
} from "../delivery-endpoint-labels";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Confirm } from "../ui/confirm";
import { SendFailedBanner } from "../ui/send-failed-banner";

/**
 * The person's delivery endpoints: every address outside matchwire that
 * receives their notification events, whichever app registered it. A plain
 * list in the anatomy of the connected AIs above it — a heading, one note,
 * a row per endpoint and a two-step delete. A row says where the events go,
 * which app set that up and when, and whether the endpoint receives now.
 *
 * The caller renders the section only while the person has an endpoint: an
 * empty list earns no heading and no empty state. It does not depend on a
 * connection being there, because an endpoint can outlive every connection.
 *
 * Delete is the only hand. Pausing, resuming and every other change stay
 * with the person's AI, and the delete here is the same act as the AI's.
 *
 * The list has one send. While it runs the confirming hand that was pressed
 * spins and keeps its focus, and every other hand waits. The deleted row
 * takes that hand off the page: the section is a frame and takes the focus
 * the hand dropped, and the tab panel around it does when the last row took
 * the section too (§12).
 */

export interface DeliveryEndpointView {
  id: string;
  url: string;
  registeredAt: string;
  state: DeliveryEndpointState;
  registrant: DeliveryEndpointRegistrant;
}

export function DeliveryEndpointsList({
  endpoints,
  action,
  formatDate,
}: {
  endpoints: ReadonlyArray<DeliveryEndpointView>;
  action: string;
  formatDate: (iso: string) => string;
}) {
  const { t } = useTranslation("connections");
  const deleteFetcher = useFetcher<{ ok?: true; error?: string }>();
  const succeeded = deleteFetcher.data !== undefined && "ok" in deleteFetcher.data;
  const errored = deleteFetcher.data !== undefined && "error" in deleteFetcher.data;
  const busy = deleteFetcher.state !== "idle";
  const sendingId = busy ? deleteFetcher.formData?.get("endpointId") : undefined;
  return (
    <section
      {...LIST_FRAME_PROPS}
      className="space-y-3 outline-none"
      aria-label={t("endpoints.heading")}
      onSubmitCapture={watchHandPressedInSection}
      data-testid="ai-delivery-endpoints"
    >
      <h2 className="font-semibold text-fg text-section">{t("endpoints.heading")}</h2>
      <p className="text-fg-faint text-sub" data-testid="delivery-endpoints-note">
        {t("endpoints.note")}
      </p>

      {succeeded ? (
        <Banner variant="success" data-testid="delivery-endpoints-success">
          {t("endpoints.deleteSuccess")}
        </Banner>
      ) : null}
      {errored ? (
        <Banner variant="error" data-testid="delivery-endpoints-error">
          {(deleteFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {isTransportFailed(deleteFetcher.data) ? (
        <SendFailedBanner failed={deleteFetcher.data} />
      ) : null}

      <ul className="list-none p-0">
        {endpoints.map((endpoint) => (
          <li
            key={endpoint.id}
            className="flex flex-wrap items-center justify-between gap-2 border-border-soft border-t py-3 first:border-t-0"
            data-testid={`delivery-endpoint-row-${endpoint.id}`}
          >
            {/*
              An address has no place to break, so it breaks anywhere inside
              its column, which the row's own width caps. Where the column
              and the delete button do not fit one line, the row wraps and
              the button moves under the text.
            */}
            <div className="max-w-full flex-1">
              <strong
                className="wrap-anywhere block font-semibold text-body text-fg"
                data-testid={`delivery-endpoint-url-${endpoint.id}`}
              >
                {endpoint.url}
              </strong>
              <p
                className="wrap-break-word m-0 mt-0.5 text-fg-faint text-sub"
                data-testid={`delivery-endpoint-registrant-${endpoint.id}`}
              >
                {deliveryEndpointRegistrantLine(
                  t,
                  endpoint.registrant,
                  formatDate(endpoint.registeredAt),
                )}
              </p>
              <p
                className="m-0 mt-0.5 text-fg-muted text-sub"
                data-testid={`delivery-endpoint-state-${endpoint.id}`}
              >
                {deliveryEndpointStateLabel(t, endpoint.state)}
              </p>
            </div>
            <Confirm
              className="w-full"
              variant="danger"
              trigger={
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  data-testid={`delivery-endpoint-delete-${endpoint.id}`}
                >
                  {t("endpoints.delete")}
                </Button>
              }
              question={t("endpoints.deleteQuestion", { url: endpoint.url })}
            >
              <deleteFetcher.Form method="post" action={action} className="inline-flex">
                <input type="hidden" name="_action" value="delete-endpoint" />
                <input type="hidden" name="endpointId" value={endpoint.id} />
                <Button
                  type="submit"
                  size="sm"
                  variant="danger"
                  busy={sendingId === endpoint.id}
                  disabled={busy}
                  data-testid={`delivery-endpoint-delete-confirm-${endpoint.id}`}
                >
                  {t("endpoints.deleteConfirm")}
                </Button>
              </deleteFetcher.Form>
            </Confirm>
          </li>
        ))}
      </ul>
    </section>
  );
}
