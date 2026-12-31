import type { ImportSourceKind } from "@matchwire/schema";
import type { ReactNode } from "react";
import { cn } from "./ui/cn";
import { FileIcon, GlobeIcon } from "./ui/icons";

/**
 * One material's visual face — the shelf card's anatomy shared
 * with the /privacy ① preview so the two surfaces cannot drift:
 * a `ready` thumbnail's page-1 crop, else the file-kind icon. The shelf's
 * JSON Resume badge face rides in as `jsonResumeFace` (shelf decoration —
 * the settings surface never shows a document's contents, so it passes
 * none and a resume with no thumbnail falls back to the icon). Decorative:
 * `aria-hidden`, the surrounding link or label names the material.
 */
export function MaterialVisual({
  thumbnailUrl,
  kind,
  jsonResumeFace,
}: {
  thumbnailUrl: string | null;
  kind: ImportSourceKind;
  jsonResumeFace?: ReactNode;
}) {
  const Icon = kind === "url" ? GlobeIcon : FileIcon;
  const jsonFace = kind === "file_json_resume" && jsonResumeFace !== undefined;
  const testId =
    thumbnailUrl !== null
      ? "material-thumbnail"
      : jsonFace
        ? "material-json-face"
        : "material-icon";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex h-24 w-full items-center justify-center overflow-hidden rounded-slot border border-border-soft bg-surface-2",
        testId === "material-json-face" && "flex-col gap-1.5 px-2",
      )}
      data-testid={testId}
    >
      {thumbnailUrl !== null ? (
        <img
          src={thumbnailUrl}
          alt=""
          loading="lazy"
          className="h-full w-full object-cover object-top"
        />
      ) : jsonFace ? (
        jsonResumeFace
      ) : (
        <Icon className="h-6 w-6 text-fg-faint" />
      )}
    </span>
  );
}
