import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import {
  type ImportSeat,
  importFileAccept,
  importFileSizeRefusal,
  importSeatFormats,
  importSeatTakes,
} from "../lib/import-documents";
import { Banner } from "./ui/banner";
import { cn, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { useHydrated } from "./ui/use-hydrated";

/**
 * The upload input's seat: drawn only where there is object storage, on the
 * candidate's face — so it takes JSON Resume and every document format, and
 * its `accept`, its verdict and its refusal read that one answer.
 */
const MATERIAL_UPLOAD_SEAT: ImportSeat = { acceptJson: true, storageConfigured: true };

/** One shelf material the picker offers (id/label — never contents). */
export interface MaterialPickerShelfEntry {
  id: string;
  label: string;
}

/**
 * The material answer's shared picker: pick one shelf
 * material (radio) or stage a new file. Its one consumer is the decision
 * card's material answer, on every face that draws the card. Controlled: the
 * caller owns `{sourceId, file}` and clears the other side on change (the
 * file input's DOM value is cleared here whenever `file` goes null — a form
 * serialization must never carry a deselected file). The radio carries
 * `value` and the file input carries `fileInputName` for a form-borne
 * caller; the decision card is fetcher-borne, assembles its own payload and
 * simply ignores the names.
 *
 * An option's name is drawn whole: it folds beside its radio and is never cut
 * (D-331) — two names that differ only at the end are told apart where the
 * person picks. The name wears `wrap-anywhere` and nothing else; with
 * `min-w-0` beside it the document's own word-wrap would fold it too, and the
 * journey's reading could not tell the class had gone. The option's `label`
 * holds the touch target (`coarse-hit-target`, D-207), never the radio.
 *
 * A file whose name is no format the registration takes, one that holds no
 * bytes, or one over the import's per-file size limit, is refused here, when
 * it is picked, in the import's own words: nothing is staged and the input is
 * emptied, and a format refusal lists the formats this input takes. Format is
 * judged first — a filled or smaller copy of a file in the
 * wrong format would still be turned away. The server refuses the same file
 * too, but only after the whole of it has been sent.
 *
 * Where a new file cannot answer (`canUploadFile` false — a deployment with
 * no object storage), the file input is not drawn at all: its seat holds the
 * door to the profile, where pasted text becomes a material that can be
 * shared, and an empty shelf is headed by what is true there.
 */
export function MaterialSourcePicker({
  shelf,
  radioName,
  fileInputName,
  sourceId,
  file,
  onPickSource,
  onPickFile,
  testIdPrefix,
  canUploadFile = true,
}: {
  shelf: readonly MaterialPickerShelfEntry[];
  /** The radio group's name — unique per decision/declaration row. */
  radioName: string;
  /** The file input's submitted name; omit for fetcher-assembled posts. */
  fileInputName?: string;
  sourceId: string | null;
  file: File | null;
  onPickSource: (sourceId: string) => void;
  onPickFile: (file: File | null) => void;
  testIdPrefix: string;
  /** False where no file can be handed over; the profile door takes the input's seat. */
  canUploadFile?: boolean;
}) {
  const ready = useHydrated();
  const { t } = useTranslation("decisions");
  const { t: tImport } = useTranslation("import");
  /** The file last refused when it was picked, and why; cleared by the next choice. */
  const [refusedFile, setRefusedFile] = useState<{
    name: string;
    reason: "unsupported_file" | "empty_file" | "file_too_large";
  } | null>(null);
  // A file input is uncontrolled: when the caller clears the staged file
  // (picking a shelf material or a skip), the DOM value must be cleared too —
  // a native form serialization would otherwise still carry the stale file
  // and silently outrank the explicit later choice (the consent bug).
  const fileInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (file === null && fileInputRef.current !== null && fileInputRef.current.value !== "") {
      fileInputRef.current.value = "";
    }
  }, [file]);
  useEffect(() => {
    if (sourceId !== null) setRefusedFile(null);
  }, [sourceId]);
  return (
    <fieldset className="min-w-0 border-0 p-0" data-testid={`${testIdPrefix}-picker`}>
      <legend className="p-0 font-semibold text-fg text-meta">
        {shelf.length > 0
          ? t("card.materialPick")
          : canUploadFile
            ? t("card.materialEmptyShelf")
            : t("card.materialNoneShareable")}
      </legend>
      {shelf.length > 0 ? (
        <div className="mt-1.5 flex flex-col gap-1.5">
          {shelf.map((entry) => (
            <label
              key={entry.id}
              className="coarse-hit-target flex min-w-0 items-center gap-2 text-body text-fg"
              data-testid={`${testIdPrefix}-option-${entry.id}`}
            >
              <input
                type="radio"
                name={radioName}
                disabled={!ready}
                value={entry.id}
                checked={sourceId === entry.id}
                onChange={() => onPickSource(entry.id)}
              />
              <span className="wrap-anywhere" data-testid={`${testIdPrefix}-name-${entry.id}`}>
                {entry.label}
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {canUploadFile ? (
        <label className="mt-2 flex min-w-0 flex-col gap-1 text-fg-muted text-meta">
          {t("card.materialUpload")}
          <input
            ref={fileInputRef}
            type="file"
            accept={importFileAccept(MATERIAL_UPLOAD_SEAT)}
            {...(fileInputName !== undefined && { name: fileInputName })}
            data-testid={`${testIdPrefix}-file`}
            onChange={(event) => {
              const picked = event.target.files?.[0] ?? null;
              const reason =
                picked === null
                  ? null
                  : importSeatTakes(MATERIAL_UPLOAD_SEAT, picked.name)
                    ? importFileSizeRefusal(picked.size)
                    : "unsupported_file";
              if (picked !== null && reason !== null) {
                event.target.value = "";
                setRefusedFile({ name: picked.name, reason });
                onPickFile(null);
                return;
              }
              setRefusedFile(null);
              onPickFile(picked);
            }}
          />
        </label>
      ) : (
        <p className="m-0 mt-2">
          <Link
            to="/profile"
            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
            data-testid={`${testIdPrefix}-add-in-profile`}
          >
            {t("card.materialAddInProfile")}
          </Link>
        </p>
      )}
      {refusedFile !== null ? (
        <Banner
          variant="error"
          className="wrap-anywhere mt-2"
          data-testid={`${testIdPrefix}-file-refused`}
        >
          {refusedFile.reason === "unsupported_file"
            ? tImport("formError.unsupported_file", {
                formats: importSeatFormats(MATERIAL_UPLOAD_SEAT),
                name: refusedFile.name,
              })
            : tImport(`formError.${refusedFile.reason}`, { name: refusedFile.name })}
        </Banner>
      ) : null}
      {file !== null ? (
        <p
          className="wrap-anywhere m-0 mt-1 text-fg-faint text-sub"
          data-testid={`${testIdPrefix}-staged`}
        >
          {file.name}
        </p>
      ) : null}
    </fieldset>
  );
}
