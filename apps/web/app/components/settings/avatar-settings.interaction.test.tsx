// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { AvatarCropDialog, AvatarSettings } from "./avatar-settings";

/**
 * The crop dialog's whole keyboard grammar: the range slider zooms, the
 * focused viewport pans with arrow keys (clamped at the image edge), and Save
 * hands the caller the resulting crop state. Radix does not render closed
 * portal content in jsdom, so a transparent stub exposes the structure (the
 * dropdown-stub pattern); the crop arithmetic itself is pure and covered in
 * `avatar-crop.test.ts`.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../ui/dialog", () => {
  type MockProps = { children?: React.ReactNode } & Record<string, unknown>;
  const Block = ({ children, ...rest }: MockProps) => <div {...rest}>{children}</div>;
  return {
    Dialog: ({ children }: MockProps) => <>{children}</>,
    DialogContent: Block,
    DialogHeader: Block,
    DialogTitle: ({ children }: MockProps) => <h2>{children}</h2>,
    DialogDescription: ({ children }: MockProps) => <p>{children}</p>,
    DialogFooter: Block,
  };
});

const fetcher = vi.hoisted(() => ({ submit: null as ((...args: unknown[]) => void) | null }));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: (() => ({
      state: "idle",
      data: undefined,
      submit: (...args: unknown[]) => fetcher.submit?.(...args),
    })) as unknown as typeof actual.useFetcher,
  };
});

const SOURCE = { url: "blob:avatar-test", width: 1024, height: 768 };

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderDialog() {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <AvatarCropDialog source={SOURCE} onCancel={onCancel} onConfirm={onConfirm} />
      </I18nextProvider>,
    );
  });
  const query = <T extends Element>(testId: string): T => {
    const found = container?.querySelector(`[data-testid="${testId}"]`);
    if (found === null || found === undefined) throw new Error(`missing ${testId}`);
    return found as T;
  };
  return { onConfirm, onCancel, query };
}

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function setSliderValue(slider: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(slider, value);
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const pressKey = (element: Element, key: string, times = 1) => {
  for (let i = 0; i < times; i += 1) {
    act(() => {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  }
};

const click = (element: Element) => {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

describe("AvatarCropDialog", () => {
  it("the zoom slider drives the confirmed crop state", () => {
    const { onConfirm, query } = renderDialog();
    const slider = query<HTMLInputElement>("avatar-zoom");
    expect(slider.value).toBe("1");
    setSliderValue(slider, "2");
    expect(slider.value).toBe("2");
    click(query("avatar-crop-apply"));
    expect(onConfirm).toHaveBeenCalledWith({ zoom: 2, panX: 0, panY: 0 });
  });

  // D-282: the slider grows as its own box under a coarse pointer; the crop
  // viewport is far past 44 at any width it is drawn and wears nothing.
  // D-283: the viewport is a square of at most 288 that never outgrows its card.
  it("the zoom slider wears coarse-hit-target; the crop viewport is a square capped by its card", () => {
    const { query } = renderDialog();
    expect(query("avatar-zoom").className.startsWith("coarse-hit-target ")).toBe(true);
    const viewport = query("avatar-crop-viewport").className.split(" ");
    expect(viewport).toContain("aspect-square");
    expect(viewport).toContain("w-72");
    expect(viewport).toContain("max-w-full");
    expect(viewport).not.toContain("size-72");
    expect(viewport).not.toContain("coarse-hit-target");
  });

  // D-283: the picture is sized against the frame, never in px, so a narrower
  // frame shows the same square. The actual-size preview stays in px.
  it("the viewport's picture is placed in shares of the frame; the preview in px", () => {
    const { query } = renderDialog();
    setSliderValue(query<HTMLInputElement>("avatar-zoom"), "2");
    const bridge = (testId: string) => {
      const style = query(testId).querySelector("img")?.style;
      return ["w", "h", "x", "y"].map((key) => style?.getPropertyValue(`--avatar-crop-${key}`));
    };
    // Zoom 2 on 1024×768 sees the 384 square at (320, 192).
    const [w, h, x, y] = bridge("avatar-crop-viewport").map((value) => {
      expect(value?.endsWith("%")).toBe(true);
      return Number.parseFloat(value ?? "");
    });
    expect(w).toBeCloseTo((1024 / 384) * 100, 5);
    expect(h).toBeCloseTo((768 / 384) * 100, 5);
    expect(x).toBeCloseTo((-320 / 1024) * 100, 5);
    expect(y).toBeCloseTo((-192 / 768) * 100, 5);
    for (const value of bridge("avatar-crop-preview")) expect(value?.endsWith("px")).toBe(true);
  });

  it("arrow keys pan the focused viewport by a view fraction, clamped at the edge", () => {
    const { onConfirm, query } = renderDialog();
    const viewport = query<HTMLElement>("avatar-crop-viewport");
    // A real button is natively focusable — the keyboard grammar needs no tabIndex.
    expect(viewport.tagName).toBe("BUTTON");
    pressKey(viewport, "ArrowRight");
    click(query("avatar-crop-apply"));
    // One nudge = 5% of the visible square (768px at zoom 1).
    expect(onConfirm).toHaveBeenLastCalledWith({
      zoom: 1,
      panX: expect.closeTo(768 * 0.05, 5) as number,
      panY: 0,
    });
    //20 more presses run into the clamp: (1024 - 768) / 2 = 128.
    pressKey(viewport, "ArrowRight", 20);
    click(query("avatar-crop-apply"));
    expect(onConfirm).toHaveBeenLastCalledWith({ zoom: 1, panX: 128, panY: 0 });
    // The vertical axis is already exhausted at zoom 1 on a landscape image.
    pressKey(viewport, "ArrowDown");
    click(query("avatar-crop-apply"));
    expect(onConfirm).toHaveBeenLastCalledWith({ zoom: 1, panX: 128, panY: 0 });
  });

  describe("pointer drag", () => {
    const hadCapture = Object.hasOwn(HTMLElement.prototype, "setPointerCapture");
    const originalCapture = HTMLElement.prototype.setPointerCapture;
    beforeEach(() => {
      // jsdom has no pointer capture; the drag only needs the call to succeed.
      HTMLElement.prototype.setPointerCapture = () => {};
    });
    afterEach(() => {
      if (hadCapture) HTMLElement.prototype.setPointerCapture = originalCapture;
      else Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
    });

    const drag = (viewport: Element, from: [number, number], to: [number, number]) => {
      const fire = (type: string, [clientX, clientY]: [number, number]) => {
        act(() => {
          viewport.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY }));
        });
      };
      fire("pointerdown", from);
      fire("pointermove", to);
      fire("pointerup", to);
    };

    it("moves the crop window opposite to the pointer, in source pixels at the viewport's scale", () => {
      const { onConfirm, query } = renderDialog();
      setSliderValue(query<HTMLInputElement>("avatar-zoom"), "2");
      const viewport = query<HTMLElement>("avatar-crop-viewport");
      // Zoom 2 shows a 384px square in the 288px viewport: 1 screen px = 4/3 source px.
      drag(viewport, [200, 200], [190, 200]);
      click(query("avatar-crop-apply"));
      expect(onConfirm).toHaveBeenLastCalledWith({
        zoom: 2,
        panX: expect.closeTo(40 / 3, 5) as number,
        panY: 0,
      });
      drag(viewport, [200, 200], [200, 190]);
      click(query("avatar-crop-apply"));
      expect(onConfirm).toHaveBeenLastCalledWith({
        zoom: 2,
        panX: expect.closeTo(40 / 3, 5) as number,
        panY: expect.closeTo(40 / 3, 5) as number,
      });
    });

    it("a narrower drawn frame moves the picture with the pointer at the frame's own scale", () => {
      const { onConfirm, query } = renderDialog();
      setSliderValue(query<HTMLInputElement>("avatar-zoom"), "2");
      const viewport = query<HTMLElement>("avatar-crop-viewport");
      // The frame as a 320-wide screen draws it: 256 inside its border.
      Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 256 });
      // Zoom 2 shows a 384px square in 256px: 1 screen px = 1.5 source px.
      drag(viewport, [200, 200], [190, 200]);
      click(query("avatar-crop-apply"));
      expect(onConfirm).toHaveBeenLastCalledWith({ zoom: 2, panX: 15, panY: 0 });
    });

    it("clamps a long drag at the image edge on both axes", () => {
      const { onConfirm, query } = renderDialog();
      setSliderValue(query<HTMLInputElement>("avatar-zoom"), "2");
      drag(query("avatar-crop-viewport"), [200, 200], [1200, 1200]);
      click(query("avatar-crop-apply"));
      // (1024 - 384) / 2 = 320 and (768 - 384) / 2 = 192.
      expect(onConfirm).toHaveBeenLastCalledWith({ zoom: 2, panX: -320, panY: -192 });
    });
  });

  it("calls back without confirming on Cancel", () => {
    const { onConfirm, onCancel, query } = renderDialog();
    click(query("avatar-crop-cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

/**
 * The avatar's send carries none of the picked file's name: the picked image
 * is redrawn and sent as a new file under a fixed name, so nothing a person
 * named a file reaches a part's header. jsdom has no drawing surface and
 * loads no image, so both are stood in for.
 */
describe("AvatarSettings — what the upload sends", () => {
  afterEach(() => {
    fetcher.submit = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the redrawn image as avatar.jpg, whatever the picked file was called", async () => {
    const submit = vi.fn();
    fetcher.submit = submit;
    class LoadedImage {
      naturalWidth = 640;
      naturalHeight = 480;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        this.onload?.();
      }
    }
    vi.stubGlobal("Image", LoadedImage);
    URL.createObjectURL = vi.fn(() => "blob:avatar-picked");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" }));
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <AvatarSettings
            url={null}
            name="Taro Candidate"
            email={null}
            action="/api/settings-account"
          />
        </I18nextProvider>,
      );
    });
    const query = <T extends Element>(testId: string): T => {
      const found = container?.querySelector(`[data-testid="${testId}"]`);
      if (found === null || found === undefined) throw new Error(`missing ${testId}`);
      return found as T;
    };

    const input = query<HTMLInputElement>("avatar-file");
    const picked = new File([new Uint8Array([1, 2, 3])], "tail\\", { type: "image/png" });
    expect(picked.name.endsWith("\\")).toBe(true);
    Object.defineProperty(input, "files", { configurable: true, value: [picked] });
    act(() => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      query<HTMLElement>("avatar-crop-apply").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(submit).toHaveBeenCalledTimes(1);
    const [form, options] = submit.mock.calls[0] as [FormData, Record<string, unknown>];
    expect(options).toMatchObject({
      method: "post",
      action: "/api/settings-account",
      encType: "multipart/form-data",
    });
    const sent = form.getAll("avatar");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(File);
    expect((sent[0] as File).name).toBe("avatar.jpg");
    expect([...form.keys()].sort()).toEqual(["_action", "avatar"]);
  });
});
