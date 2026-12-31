import { describe, expect, it } from "vitest";
import {
  AVATAR_CROP_MAX_ZOOM,
  clampCropState,
  cropSourceRect,
  cropViewSize,
  nudgeCropState,
} from "./avatar-crop";

describe("cropSourceRect", () => {
  it("frames the centered largest inscribed square at zoom 1", () => {
    expect(cropSourceRect({ width: 1024, height: 768 }, { zoom: 1, panX: 0, panY: 0 })).toEqual({
      x: 128,
      y: 0,
      size: 768,
    });
    // Portrait sources center on the other axis.
    expect(cropSourceRect({ width: 600, height: 900 }, { zoom: 1, panX: 0, panY: 0 })).toEqual({
      x: 0,
      y: 150,
      size: 600,
    });
  });

  it("zoom shrinks the framed square around the pan center", () => {
    const rect = cropSourceRect({ width: 1000, height: 1000 }, { zoom: 2, panX: 0, panY: 0 });
    expect(rect).toEqual({ x: 250, y: 250, size: 500 });
  });

  it("pan displaces the frame in source pixels and clamps at the edges", () => {
    expect(cropSourceRect({ width: 1024, height: 768 }, { zoom: 1, panX: -500, panY: 0 })).toEqual({
      x: 0,
      y: 0,
      size: 768,
    });
    expect(cropSourceRect({ width: 1024, height: 768 }, { zoom: 1, panX: 500, panY: 123 })).toEqual(
      {
        x: 256,
        y: 0,
        size: 768,
      },
    );
    const inside = cropSourceRect({ width: 1024, height: 768 }, { zoom: 2, panX: 10, panY: -20 });
    expect(inside).toEqual({ x: 128 + 192 + 10, y: 192 - 20, size: 384 });
  });

  it("the rect never leaves the image for any pan/zoom", () => {
    for (const zoom of [0.5, 1, 1.7, 3, 99]) {
      for (const pan of [-1e6, -37, 0, 41, 1e6]) {
        const rect = cropSourceRect({ width: 1024, height: 768 }, { zoom, panX: pan, panY: -pan });
        expect(rect.x).toBeGreaterThanOrEqual(0);
        expect(rect.y).toBeGreaterThanOrEqual(0);
        expect(rect.x + rect.size).toBeLessThanOrEqual(1024);
        expect(rect.y + rect.size).toBeLessThanOrEqual(768);
      }
    }
  });
});

describe("clampCropState", () => {
  it("clamps zoom into the slider range", () => {
    expect(clampCropState({ width: 100, height: 100 }, { zoom: 0.1, panX: 0, panY: 0 }).zoom).toBe(
      1,
    );
    expect(clampCropState({ width: 100, height: 100 }, { zoom: 99, panX: 0, panY: 0 }).zoom).toBe(
      AVATAR_CROP_MAX_ZOOM,
    );
  });

  it("re-clamps pan when zooming back out", () => {
    // At zoom 2 the frame can pan; snapping zoom back to 1 must pull it in.
    const panned = clampCropState({ width: 1000, height: 1000 }, { zoom: 2, panX: 250, panY: 250 });
    expect(panned).toEqual({ zoom: 2, panX: 250, panY: 250 });
    expect(clampCropState({ width: 1000, height: 1000 }, { ...panned, zoom: 1 })).toEqual({
      zoom: 1,
      panX: 0,
      panY: 0,
    });
  });
});

describe("nudgeCropState", () => {
  it("moves by a fixed fraction of the visible square per arrow press", () => {
    const step = cropViewSize({ width: 1024, height: 768 }, 2) * 0.05;
    const start = { zoom: 2, panX: 0, panY: 0 };
    expect(nudgeCropState({ width: 1024, height: 768 }, start, "right").panX).toBeCloseTo(step);
    expect(nudgeCropState({ width: 1024, height: 768 }, start, "left").panX).toBeCloseTo(-step);
    expect(nudgeCropState({ width: 1024, height: 768 }, start, "down").panY).toBeCloseTo(step);
    expect(nudgeCropState({ width: 1024, height: 768 }, start, "up").panY).toBeCloseTo(-step);
  });

  it("stops at the image edge", () => {
    let state = { zoom: 1, panX: 0, panY: 0 };
    for (let i = 0; i < 20; i += 1)
      state = nudgeCropState({ width: 1024, height: 768 }, state, "right");
    // zoom 1 on a 1024×768 source: max |panX| = (1024 - 768) / 2 = 128.
    expect(state.panX).toBe(128);
    expect(nudgeCropState({ width: 1024, height: 768 }, state, "down").panY).toBe(0);
  });
});
