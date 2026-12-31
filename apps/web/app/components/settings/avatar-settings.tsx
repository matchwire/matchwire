import { AVATAR_TARGET_SIZE_PX } from "@matchwire/schema";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import {
  AVATAR_CROP_MAX_ZOOM,
  AVATAR_CROP_MIN_ZOOM,
  AVATAR_CROP_ZOOM_STEP,
  clampCropState,
  type CropState,
  cropSourceRect,
  nudgeCropState,
} from "../../lib/avatar-crop";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { navigationLabels } from "../navigation-labels";
import { PhoneSettings, type PhoneSettingsData } from "./phone-settings";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Chip } from "../ui/chip";
import { cn, FOCUS_RING } from "../ui/cn";
import { ConfirmPopover } from "../ui/confirm-popover";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { toast } from "../ui/toast";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";

/**
 * The settings modal's account tab (ADR-0157): the always-present identity
 * row (the session email — the tab's S3-independent anchor) and, with
 * storage configured, the avatar block — a circular self-display preview
 * with upload / replace / remove. Unconfigured storage omits the block
 * entirely (never a disabled face); the initials chip is the permanent
 * fallback, exactly like the header. Cropping is client-side: the dialog's
 * pan/zoom drives a canvas re-encode to a square JPEG — which also applies
 * EXIF orientation and strips metadata — so no image dependency is added.
 */

/**
 * The crop viewport's widest CSS square (`w-72`), in px. The drawn frame is
 * narrower where the card is, so this stands in only where the frame reports
 * no size at all (a DOM without layout).
 */
const CROP_VIEWPORT_PX = 288;
/** The circular actual-size preview (`size-16`), matching the block's chip. */
const PREVIEW_SIZE_PX = 64;

export interface AvatarCropSource {
  url: string;
  width: number;
  height: number;
}

/**
 * Pan/zoom crop dialog, fully keyboard-operable: the slider zooms, the
 * focused viewport pans with arrow keys, pointer drag pans directly.
 * Rendered under the caller's control (`source` non-null = open) and pure
 * over its props, so interaction tests can drive it without image decoding.
 */
export function AvatarCropDialog({
  source,
  busy = false,
  onCancel,
  onConfirm,
}: {
  source: AvatarCropSource;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (state: CropState) => void;
}) {
  const { t } = useTranslation("settings");
  const [state, setState] = useState<CropState>({ zoom: 1, panX: 0, panY: 0 });
  const dragRef = useRef<{ x: number; y: number; origin: CropState; scale: number } | null>(null);
  const rect = cropSourceRect({ width: source.width, height: source.height }, state);
  const previewScale = PREVIEW_SIZE_PX / rect.size;

  // Custom-property bridge only (the design gate bans other inline styles);
  // the utility classes consume the variables.
  const positionedImage = (box: { w: string; h: string; x: string; y: string }) => (
    <img
      src={source.url}
      alt=""
      draggable={false}
      className="pointer-events-none absolute top-0 left-0 h-(--avatar-crop-h) w-(--avatar-crop-w) max-w-none translate-x-(--avatar-crop-x) translate-y-(--avatar-crop-y)"
      style={
        {
          "--avatar-crop-w": box.w,
          "--avatar-crop-h": box.h,
          "--avatar-crop-x": box.x,
          "--avatar-crop-y": box.y,
        } as CSSProperties
      }
    />
  );
  // The frame is as wide as the card lets it be, so its picture is sized
  // against the frame itself: width and height as shares of the frame's
  // inner square, the offset as a share of the picture's own box (what a
  // translate percentage resolves against). The frame then shows exactly the
  // square that is saved, at any drawn size.
  const share = (value: number, whole: number) => `${(value / whole) * 100}%`;
  const viewportImage = positionedImage({
    w: share(source.width, rect.size),
    h: share(source.height, rect.size),
    x: share(-rect.x, source.width),
    y: share(-rect.y, source.height),
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("avatar.cropTitle")}</DialogTitle>
          <DialogDescription>{t("avatar.cropDescription")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          {/* A real button: natively focusable, so the arrow-key pan grammar
              needs no tabIndex; Enter/Space have no click action on purpose. */}
          <button
            type="button"
            aria-label={t("avatar.cropViewportLabel")}
            data-testid="avatar-crop-viewport"
            className={cn(
              "relative mx-auto block aspect-square w-72 max-w-full cursor-move touch-none select-none overflow-hidden rounded-card border border-border-soft bg-surface-2 p-0",
              FOCUS_RING,
            )}
            onKeyDown={(event) => {
              const direction = (
                {
                  ArrowLeft: "left",
                  ArrowRight: "right",
                  ArrowUp: "up",
                  ArrowDown: "down",
                } as const
              )[event.key];
              if (direction === undefined) return;
              event.preventDefault();
              setState((current) =>
                nudgeCropState({ width: source.width, height: source.height }, current, direction),
              );
            }}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              // Screen px per source px, from the frame as drawn right now.
              const drawn = event.currentTarget.clientWidth;
              dragRef.current = {
                x: event.clientX,
                y: event.clientY,
                origin: state,
                scale: (drawn > 0 ? drawn : CROP_VIEWPORT_PX) / rect.size,
              };
            }}
            onPointerMove={(event) => {
              const drag = dragRef.current;
              if (drag === null) return;
              // Dragging moves the image with the pointer, so the crop
              // window displaces the opposite way, in source pixels.
              const displacementX = (event.clientX - drag.x) / drag.scale;
              const displacementY = (event.clientY - drag.y) / drag.scale;
              setState(
                clampCropState(
                  { width: source.width, height: source.height },
                  {
                    ...drag.origin,
                    panX: drag.origin.panX - displacementX,
                    panY: drag.origin.panY - displacementY,
                  },
                ),
              );
            }}
            onPointerUp={() => {
              dragRef.current = null;
            }}
          >
            {viewportImage}
            {/* Circular frame hint over the square crop (the stored image is
                square; every display surface masks it round). */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-full border-2 border-border"
            />
          </button>
          <label className="flex items-center gap-3">
            <span className="shrink-0 text-fg-muted text-meta">{t("avatar.zoom")}</span>
            <input
              type="range"
              min={AVATAR_CROP_MIN_ZOOM}
              max={AVATAR_CROP_MAX_ZOOM}
              step={AVATAR_CROP_ZOOM_STEP}
              value={state.zoom}
              onChange={(event) =>
                setState((current) =>
                  clampCropState(
                    { width: source.width, height: source.height },
                    {
                      ...current,
                      zoom: Number(event.target.value),
                    },
                  ),
                )
              }
              className={cn("coarse-hit-target min-w-0 flex-1 cursor-pointer", FOCUS_RING)}
              data-testid="avatar-zoom"
            />
          </label>
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="relative size-16 shrink-0 overflow-hidden rounded-full border border-border-soft bg-surface-2"
              data-testid="avatar-crop-preview"
            >
              {positionedImage({
                w: `${source.width * previewScale}px`,
                h: `${source.height * previewScale}px`,
                x: `${-rect.x * previewScale}px`,
                y: `${-rect.y * previewScale}px`,
              })}
            </span>
            <span className="text-fg-faint text-sub">{t("avatar.previewNote")}</span>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel} data-testid="avatar-crop-cancel">
            {t("avatar.cancel")}
          </Button>
          <Button
            variant="solid"
            busy={busy}
            onClick={() => onConfirm(state)}
            data-testid="avatar-crop-apply"
          >
            {t("avatar.apply")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AvatarSettings({
  url,
  name,
  email,
  action,
  active = true,
}: {
  /** Presigned avatar URL from shell identity — the header chip's own source. */
  url: string | null;
  /** Shell display name (the initial's first source, like the header). */
  name: string | null;
  /** Session email — the nameless candidate's identity anchor. */
  email: string | null;
  /** The account resource route the sibling-tab grammar posts to. */
  action: string;
  /** False (the tab left behind, keep-mounted) disarms delete and crop. */
  active?: boolean;
}) {
  const { t } = useTranslation("settings");
  const { t: tShell } = useTranslation("shell");
  const fetcher = useFetcher<{ ok: true } | { error: string }>();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [source, setSource] = useState<(AvatarCropSource & { element: HTMLImageElement }) | null>(
    null,
  );
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const pendingRef = useRef<"upload" | "delete" | null>(null);

  // Same three-source rule as the header chip.
  const displayName = name ?? email ?? navigationLabels(tShell).accountFallback;
  const initial = [...displayName][0] ?? "";

  useEffect(() => {
    if (fetcher.state === "submitting" || fetcher.data === undefined) return;
    const intent = pendingRef.current;
    if (intent === null) return;
    pendingRef.current = null;
    if ("ok" in fetcher.data) {
      toast({
        title: intent === "delete" ? t("avatar.toast.deleted") : t("avatar.toast.saved"),
      });
    }
  }, [fetcher.state, fetcher.data, t]);

  useEffect(() => {
    // Keep-mounted panels: leaving the tab disarms the portal
    // delete confirm and closes an open crop dialog — an armed face must
    // never float over another tab, and the modal's hidden-panel disarm
    // only reaches INLINE confirms.
    if (active) return;
    setDeleteOpen(false);
    setSource((current) => {
      if (current !== null) URL.revokeObjectURL(current.url);
      return null;
    });
  }, [active]);

  const closeCrop = () => {
    if (source !== null) URL.revokeObjectURL(source.url);
    setSource(null);
  };

  const pickFile = (file: File) => {
    setClientError(null);
    const objectUrl = URL.createObjectURL(file);
    const element = new Image();
    element.onload = () => {
      setSource({
        url: objectUrl,
        width: element.naturalWidth,
        height: element.naturalHeight,
        element,
      });
    };
    element.onerror = () => {
      // Undecodable locally — the same closed vocabulary the server answers.
      URL.revokeObjectURL(objectUrl);
      setClientError(t("avatar.error.unsupported_format"));
    };
    element.src = objectUrl;
  };

  const confirmCrop = async (state: CropState) => {
    if (source === null) return;
    const rect = cropSourceRect({ width: source.width, height: source.height }, state);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_TARGET_SIZE_PX;
    canvas.height = AVATAR_TARGET_SIZE_PX;
    const context = canvas.getContext("2d");
    if (context === null) {
      closeCrop();
      setClientError(t("avatar.error.upload_failed"));
      return;
    }
    // The canvas re-encode applies EXIF orientation and drops metadata/GPS.
    context.drawImage(
      source.element,
      rect.x,
      rect.y,
      rect.size,
      rect.size,
      0,
      0,
      AVATAR_TARGET_SIZE_PX,
      AVATAR_TARGET_SIZE_PX,
    );
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.9),
    );
    closeCrop();
    if (blob === null) {
      setClientError(t("avatar.error.upload_failed"));
      return;
    }
    const formData = new FormData();
    formData.set("_action", "upload-avatar");
    formData.append("avatar", new File([blob], "avatar.jpg", { type: "image/jpeg" }));
    pendingRef.current = "upload";
    fetcher.submit(formData, {
      method: "post",
      action,
      encType: "multipart/form-data",
    });
  };

  const requestDelete = () => {
    const formData = new FormData();
    formData.set("_action", "delete-avatar");
    pendingRef.current = "delete";
    fetcher.submit(formData, { method: "post", action });
  };

  const serverError =
    fetcher.data !== undefined && "error" in fetcher.data ? fetcher.data.error : null;
  const error = clientError ?? serverError;

  return (
    <div className="flex flex-col gap-2" data-testid="avatar-settings">
      <div className="flex items-center gap-4">
        <span
          aria-hidden="true"
          className="inline-flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border-soft bg-surface-2"
        >
          {url !== null && url !== failedUrl ? (
            <img
              src={url}
              alt=""
              className="h-full w-full object-cover"
              onError={() => setFailedUrl(url)}
              data-testid="avatar-settings-image"
            />
          ) : (
            <span
              className="font-bold text-fg-muted text-title"
              data-testid="avatar-settings-initial"
            >
              {initial}
            </span>
          )}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="solid"
            size="sm"
            busy={fetcher.state !== "idle"}
            onClick={() => fileInputRef.current?.click()}
            data-testid="avatar-change"
          >
            {t("avatar.change")}
          </Button>
          {url !== null ? (
            <ConfirmPopover
              variant="danger"
              open={deleteOpen}
              onOpenChange={setDeleteOpen}
              label={t("avatar.delete")}
              trigger={
                <Button variant="ghost" size="sm" data-testid="avatar-delete-open">
                  {t("avatar.delete")}
                </Button>
              }
            >
              <p className="m-0 text-body text-fg">{t("avatar.deleteConfirm")}</p>
              <Button
                size="sm"
                variant="danger"
                data-testid="avatar-delete-confirm"
                onClick={() => {
                  setDeleteOpen(false);
                  requestDelete();
                }}
              >
                {t("avatar.deleteConfirmAction")}
              </Button>
            </ConfirmPopover>
          ) : null}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="hidden"
          data-testid="avatar-file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Reset so re-picking the same file fires change again.
            event.target.value = "";
            if (file !== undefined) pickFile(file);
          }}
        />
      </div>
      {error !== null ? (
        <Banner variant="error" data-testid="avatar-error">
          {error}
        </Banner>
      ) : null}
      {isTransportFailed(fetcher.data) ? <SendFailedBanner failed={fetcher.data} /> : null}
      {source !== null ? (
        <AvatarCropDialog
          source={source}
          busy={fetcher.state !== "idle"}
          onCancel={closeCrop}
          onConfirm={(state) => {
            void confirmCrop(state);
          }}
        />
      ) : null}
    </div>
  );
}

export interface AccountSettingsData {
  /** Session email — the identity row's value; present regardless of storage. */
  email: string;
  /** False omits the avatar block entirely (the storage degrade). */
  avatarStorageConfigured: boolean;
  /** Saved IANA time zone; null means the device setting is used. */
  timeZone?: string | null;
  /** The phone row's state; `smsConfigured: false` omits the row. */
  phone?: PhoneSettingsData;
}

/**
 * The name row's prefill (ADR-0188): the current display name, one string.
 * The row edits `persons.name` directly.
 */
export interface AccountNameEditor {
  name: string;
}

/**
 * The staff-only name row inside the profile section, right under the
 * identity row: one prefilled input and the save verb at the right end, under
 * the rule that separates it from the identity row, posting `save-name` on the same fetcher
 * grammar as the time zone; the success and refusal Banners sit above the
 * row like the time-zone section's. Rendered only when the mount hands it a
 * prefill — the candidate modal never does (a candidate's name is profile
 * material, edited on `/profile`).
 */
function AccountNameRow({ editor, action }: { editor: AccountNameEditor; action: string }) {
  const { t } = useTranslation("settings");
  const nameFetcher = useFetcher<{ ok?: true; error?: string }>();
  return (
    <div className="space-y-2 border-border-soft border-t py-3" data-testid="account-name">
      {nameFetcher.data?.error === undefined ? null : (
        <Banner variant="error" data-testid="account-name-error">
          {nameFetcher.data.error}
        </Banner>
      )}
      {isTransportFailed(nameFetcher.data) ? <SendFailedBanner failed={nameFetcher.data} /> : null}
      {nameFetcher.data?.ok === true ? (
        <Banner variant="success">{t("account.nameSaved")}</Banner>
      ) : null}
      <nameFetcher.Form
        method="post"
        action={action}
        className="flex flex-wrap items-end gap-x-4 gap-y-1"
      >
        <input type="hidden" name="_action" value="save-name" />
        <span className="min-w-48 flex-1">
          <label className="block font-semibold text-body text-fg" htmlFor="account-name-input">
            {t("account.nameLabel")}
          </label>
          <Input
            id="account-name-input"
            name="name"
            defaultValue={editor.name}
            autoComplete="name"
            className="mt-1"
            data-testid="account-name-input"
          />
        </span>
        <Button
          size="control"
          type="submit"
          variant="solid"
          busy={nameFetcher.state !== "idle"}
          data-testid="account-name-save"
        >
          {t("account.nameSave")}
        </Button>
      </nameFetcher.Form>
    </div>
  );
}

/**
 * The account tab body: the identity row anchors the tab in every storage
 * configuration (and is the e2e/VRT probe), the avatar block joins it only
 * when storage is configured. The display URL arrives from shell identity
 * (`AppShell` → the realm's settings modal — candidate, staff), the same presign the header
 * chip renders — a fetcher save
 * revalidates the shell, so chip and block refresh together. Realm-neutral
 * by construction: only `action` and the identity props differ between the
 * two mounts.
 */
export function AccountSettings({
  data,
  avatarUrl,
  name,
  action,
  active = true,
  nameEditor,
}: {
  data: AccountSettingsData;
  /** Presigned avatar URL from shell identity; null = the initials chip. */
  avatarUrl: string | null;
  /** Shell display name (the initial's first source, like the header). */
  name: string | null;
  action: string;
  /** Whether the account tab is the ACTIVE one (keep-mounted discipline). */
  active?: boolean;
  /** The staff realm's name row prefill (ADR-0188); omitted = no name row. */
  nameEditor?: AccountNameEditor;
}) {
  const { t } = useTranslation("settings");
  const deviceTimeZone = useDeviceTimeZone();
  const timeZoneFetcher = useFetcher<{ ok?: true; error?: string }>();
  return (
    <div className="space-y-6">
      <div>
        <h2
          className="m-0 font-semibold text-fg text-section"
          data-testid="account-profile-heading"
        >
          {t("account.profileHeading")}
        </h2>
        {/* The read-only identity row: the row-item grammar minus the verb —
            label + value, the signed-in state as one quiet chip. */}
        <div
          className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 py-3"
          data-testid="account-identity"
        >
          <span className="min-w-48 flex-1">
            <span className="block font-semibold text-body text-fg">{t("account.emailLabel")}</span>
            <span className="block truncate text-fg-muted text-meta" data-testid="account-email">
              {data.email}
            </span>
          </span>
          <Chip tier="quiet">{t("account.signedInAs")}</Chip>
        </div>
        {nameEditor !== undefined ? <AccountNameRow editor={nameEditor} action={action} /> : null}
        {data.phone?.smsConfigured === true ? (
          <div className="border-border-soft border-t py-3">
            <PhoneSettings data={data.phone} action={action} />
          </div>
        ) : null}
      </div>
      {data.avatarStorageConfigured ? (
        <AvatarSettings
          url={avatarUrl}
          name={name}
          email={data.email}
          action={action}
          active={active}
        />
      ) : null}
      <section data-testid="account-time-zone">
        <h2 className="m-0 font-semibold text-fg text-section">{t("account.timeZoneHeading")}</h2>
        <div className="mt-4 space-y-3" data-testid="account-time-zone-content">
          {timeZoneFetcher.data?.error === undefined ? null : (
            <Banner variant="error">{timeZoneFetcher.data.error}</Banner>
          )}
          {isTransportFailed(timeZoneFetcher.data) ? (
            <SendFailedBanner failed={timeZoneFetcher.data} />
          ) : null}
          {timeZoneFetcher.data?.ok === true ? (
            <Banner variant="success">{t("account.timeZoneSaved")}</Banner>
          ) : null}
          <timeZoneFetcher.Form method="post" action={action} className="flex flex-wrap gap-2.5">
            <input type="hidden" name="_action" value="save-time-zone" />
            <label className="max-w-full" htmlFor="account-time-zone-select">
              <span className="sr-only">{t("account.timeZoneLabel")}</span>
              <Select
                id="account-time-zone-select"
                name="timeZone"
                defaultValue={data.timeZone ?? ""}
                data-testid="account-time-zone-select"
              >
                <option value="">{t("account.timeZoneDeviceOption", { deviceTimeZone })}</option>
                {Intl.supportedValuesOf("timeZone").map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </Select>
            </label>
            <Button
              size="control"
              type="submit"
              variant="solid"
              data-testid="account-time-zone-save"
            >
              {t("account.timeZoneSave")}
            </Button>
          </timeZoneFetcher.Form>
        </div>
      </section>
    </div>
  );
}
