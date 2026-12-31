import { useTranslation } from "react-i18next";
import { formatDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { cn, STANDALONE_LINK_CLASSES } from "../ui/cn";
import { FileIcon } from "../ui/icons";
import { SECTION_HEADING_CLASSES } from "../ui/section-heading";
import { ENTRY_CLASSES, LIST_CLASSES, SECTION_CARD_CLASSES } from "./room-classes";
import type { RoomMaterialEntry } from "./types";

/**
 * The room's candidate materials section (ADR-0159): the materials the
 * candidate's staged-disclosure gate opened toward this organization. Cards
 * are file-kind icon + label + kind + import date — deliberately NO
 * thumbnail (a page-1 render IS material content; every look at content
 * rides the recorded open route). URL import rows never cross this boundary;
 * their public coordinate rides the profile links. Zero rows
 * render NOTHING — "no materials" and "none opened" are indistinguishable
 * (no existence oracle).
 */
export function RoomMaterialsSection({ materials }: { materials: RoomMaterialEntry[] }) {
  const { t, i18n } = useTranslation("candidates");
  const deviceTimeZone = useDeviceTimeZone();
  if (materials.length === 0) return null;
  return (
    <section data-testid="room-materials" className={SECTION_CARD_CLASSES}>
      <h2 className={SECTION_HEADING_CLASSES}>{t("candidateDetail.materials.heading")}</h2>
      <p className="m-0 text-fg-muted text-sub">{t("candidateDetail.materials.note")}</p>
      <ul className={LIST_CLASSES} data-testid="room-materials-rows">
        {materials.map((material) => {
          return (
            <li
              key={material.id}
              className={ENTRY_CLASSES}
              data-testid={`room-material-${material.id}`}
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="flex items-center gap-x-2">
                  <FileIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-fg-faint" />
                  <span
                    className="wrap-anywhere text-sub"
                    data-testid={`room-material-name-${material.id}`}
                  >
                    {material.label}
                  </span>
                </span>
                <span className="text-fg-muted text-meta">
                  {t(`candidateDetail.materials.kind.${material.kind}`)}
                </span>
                <span className="text-fg-muted text-meta">
                  {t("candidateDetail.materials.importedAt", {
                    date: formatDate(new Date(material.createdAt), deviceTimeZone, i18n.language),
                  })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {material.openHref !== null ? (
                  <a
                    href={material.openHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                    aria-label={`${t("candidateDetail.materials.open")}: ${material.label}`}
                    data-testid={`room-material-open-${material.id}`}
                  >
                    {t("candidateDetail.materials.open")}
                  </a>
                ) : null}
                {material.downloadHref !== null ? (
                  <a
                    href={material.downloadHref}
                    className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                    aria-label={`${t("candidateDetail.materials.download")}: ${material.label}`}
                    data-testid={`room-material-download-${material.id}`}
                  >
                    {t("candidateDetail.materials.download")}
                  </a>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
