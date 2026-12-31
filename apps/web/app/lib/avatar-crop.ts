/**
 * Crop arithmetic for the avatar dialog, kept pure so pan/zoom → source-rect
 * mapping is unit-testable without a browser. The model: a square viewport
 * shows a `min(width, height) / zoom` square of the source image whose center
 * is the image center displaced by the pan (in source pixels); the rect is
 * always clamped fully inside the image, so the canvas draw never samples
 * outside it.
 */

export interface CropState {
  /** 1 = the largest inscribed square; larger zooms in. */
  zoom: number;
  /** Crop-center displacement from the image center, in source pixels. */
  panX: number;
  panY: number;
}

export interface CropSourceRect {
  x: number;
  y: number;
  size: number;
}

export const AVATAR_CROP_MIN_ZOOM = 1;
export const AVATAR_CROP_MAX_ZOOM = 3;
/** Zoom slider granularity. */
export const AVATAR_CROP_ZOOM_STEP = 0.01;
/** Arrow-key pan step as a fraction of the visible square's side. */
const KEYBOARD_PAN_FRACTION = 0.05;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export interface ImageSize {
  width: number;
  height: number;
}

/** The side of the square the viewport shows, in source pixels. */
export function cropViewSize({ width, height }: ImageSize, zoom: number): number {
  const clampedZoom = clamp(zoom, AVATAR_CROP_MIN_ZOOM, AVATAR_CROP_MAX_ZOOM);
  return Math.min(width, height) / clampedZoom;
}

/** Clamp zoom into range and pan so the crop square stays inside the image. */
export function clampCropState({ width, height }: ImageSize, state: CropState): CropState {
  const zoom = clamp(state.zoom, AVATAR_CROP_MIN_ZOOM, AVATAR_CROP_MAX_ZOOM);
  const size = cropViewSize({ width, height }, zoom);
  const maxPanX = Math.max(0, (width - size) / 2);
  const maxPanY = Math.max(0, (height - size) / 2);
  return {
    zoom,
    panX: clamp(state.panX, -maxPanX, maxPanX),
    panY: clamp(state.panY, -maxPanY, maxPanY),
  };
}

/** The clamped source rectangle the crop currently frames. */
export function cropSourceRect({ width, height }: ImageSize, state: CropState): CropSourceRect {
  const clamped = clampCropState({ width, height }, state);
  const size = cropViewSize({ width, height }, clamped.zoom);
  const cropCenterX = width / 2 + clamped.panX;
  const cropCenterY = height / 2 + clamped.panY;
  return {
    x: cropCenterX - size / 2,
    y: cropCenterY - size / 2,
    size,
  };
}

/** One arrow-key nudge: a fixed fraction of the visible square, pre-clamped. */
export function nudgeCropState(
  { width, height }: ImageSize,
  state: CropState,
  direction: "left" | "right" | "up" | "down",
): CropState {
  const step = cropViewSize({ width, height }, state.zoom) * KEYBOARD_PAN_FRACTION;
  const delta = {
    left: { panX: -step, panY: 0 },
    right: { panX: step, panY: 0 },
    up: { panX: 0, panY: -step },
    down: { panX: 0, panY: step },
  }[direction];
  return clampCropState(
    { width, height },
    {
      ...state,
      panX: state.panX + delta.panX,
      panY: state.panY + delta.panY,
    },
  );
}
