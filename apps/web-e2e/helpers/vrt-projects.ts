import { devices, type PlaywrightTestProject } from "@playwright/test";

export type VrtViewport = "desktop" | "mobile" | "tablet";
export type VrtProjectTheme = "light" | "dark";

/**
 * The tag every real-page picture carries (`pages.vrt.spec.ts`,
 * `legal-notice.vrt.spec.ts`). `playwright.vrt.config.ts` keeps it out of
 * every dark project, so a page is shot in light only: at desktop, at mobile,
 * and at tablet where it opts in. The styleguide's pictures carry no tag and
 * still run in desktop-dark and mobile-dark (ADR-0097). The EE lane reads the
 * same projects, and its page tests carry the tag too, so no dark project
 * shoots an EE page either.
 */
export const VRT_PAGE_SHOT_TAG = "@page-shot";

/**
 * The browser a VRT project renders in, shared by the visual and the axe
 * lanes (ADR-0097: one inventory, one matrix). Desktop is the Chrome desktop
 * descriptor at 1280×720; mobile is the 390×844 smoke whose job is wrap and
 * layout breakage, not primitive-level detail; tablet is the 768×1024 width
 * where Tailwind's `md` layouts switch on, shot only by the pages
 * that opt in (`VrtPage.tablet`) and never scanned by axe
 * (`AXE_VIEWPORTS`). All fix DPR 1 so a pixel is a pixel in the baselines
 * and a DOM box in the scan.
 */
export function vrtProjectUse(project: {
  readonly viewport: VrtViewport;
  readonly theme: VrtProjectTheme;
}): NonNullable<PlaywrightTestProject["use"]> {
  switch (project.viewport) {
    case "desktop":
      return {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 1,
        colorScheme: project.theme,
      };
    case "tablet":
      return {
        viewport: { width: 768, height: 1024 },
        deviceScaleFactor: 1,
        colorScheme: project.theme,
      };
    case "mobile":
      return {
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
        colorScheme: project.theme,
      };
  }
}
