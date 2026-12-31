import { useTranslation } from "react-i18next";
import { data } from "react-router";
import { ErrorFace } from "../components/shell/route-error";
import { getFixedTForRequest } from "../i18n/i18next.server";
import type { Route } from "./+types/not-found";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

// The catch-all route must set the 404 status itself because matching the
// splat prevents unknown paths from reaching handleError. Its copy shares the
// same catalog keys as the root ErrorBoundary, and its tab title is the one
// every not-found face names itself by.
export function loader({ request }: Route.LoaderArgs) {
  const t = getFixedTForRequest(request);
  return data({ metaTitle: t("common:notFound.metaTitle") }, { status: 404 });
}

// Non-GET methods land here too: an unknown path is a 404, not a 405 hinting
// at a route that does not exist (a folded face must answer route absence for
// any method).
export function action() {
  return data(null, { status: 404 });
}

export default function NotFound() {
  const { t } = useTranslation("common");
  return (
    <ErrorFace
      heading={t("notFound.title")}
      message={t("notFound.message")}
      links={[{ to: "/", label: t("error.backHome") }]}
    />
  );
}
