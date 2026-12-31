import { expect, type Page } from "@playwright/test";
import jaCommon from "../../web/app/locales/ja/common.json" with { type: "json" };

/**
 * The walk of a list panel whose own read is cut off (design ledger D-295),
 * for the suites that hold the seeds of a panel's rows. Only the panel's read
 * of the target is gripped — the `_panel=1` read of the page the panel
 * reads — so the code, the list and every other read arrive as usual. The
 * panel must stay open over the list and say so where its content goes,
 * under the name of the kind it opened; the Banner's one hand reads again,
 * once, and the content arrives. One document throughout, and nothing is
 * sent.
 */

interface MarkedWindow {
  __panelReadFailedDocument?: boolean;
}

export async function walkCutPanelRead(
  page: Page,
  walk: {
    errors?: typeof jaCommon.error;
    /** The pathname of the panel's read of the target, e.g. `/search/<jobId>.data`. */
    readPath: string;
    /** What the panel is called until its subject answers: the kind's name. */
    kindName: string;
    /** Opens the target's panel from the list. */
    open: () => Promise<void>;
    /** The list beneath is as it was. */
    listKept: () => Promise<void>;
    /** The target's name and content are in the panel. */
    contentShown: () => Promise<void>;
  },
): Promise<void> {
  const errors = walk.errors ?? jaCommon.error;
  const isRead = (url: string) => {
    const parsed = new URL(url);
    return parsed.pathname === walk.readPath && parsed.searchParams.get("_panel") === "1";
  };
  let cut = true;
  let reads = 0;
  let sends = 0;
  await page.route(
    (url) => isRead(url.href),
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      reads += 1;
      if (cut) await route.abort("failed");
      else await route.continue();
    },
  );
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.endsWith(".data")) sends += 1;
  });
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.evaluate(() => {
    (window as MarkedWindow).__panelReadFailedDocument = true;
  });
  const sameDocument = async () =>
    expect(
      await page.evaluate(() => (window as MarkedWindow).__panelReadFailedDocument === true),
    ).toBe(true);
  const noErrorFace = async () => {
    await expect(page.getByRole("link", { name: errors.backHome })).toHaveCount(0);
    await expect(page.getByText(errors.loadFailed)).toHaveCount(0);
  };
  const panel = page.getByTestId("list-detail-panel");
  const banner = page.getByTestId("panel-read-failed");
  const retry = page.getByTestId("panel-read-failed-retry");

  // The line drops for the panel's read; the person opens the panel.
  const failed = page.waitForEvent("requestfailed", (request) => isRead(request.url()));
  await walk.open();
  await failed;

  await expect(panel).toBeVisible();
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText(errors.readFailed);
  await expect(retry).toHaveText(errors.reload);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("panel-pending")).toHaveCount(0);
  await expect(page.getByTestId("panel-not-found")).toHaveCount(0);
  await expect(page.getByTestId("panel-title")).toHaveText(walk.kindName);
  await expect(panel).toHaveAccessibleName(walk.kindName);
  await expect(page.getByTestId("panel-position")).toBeVisible();
  await expect(page.getByTestId("slide-over-close")).toBeVisible();
  await walk.listKept();
  await noErrorFace();
  await sameDocument();
  expect(reads).toBe(1);

  // The line is back: the Banner's one hand reads again, once.
  cut = false;
  const answered = page.waitForResponse((response) => isRead(response.url()) && response.ok());
  await retry.click();
  await answered;
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await walk.contentShown();
  await walk.listKept();
  await noErrorFace();
  await sameDocument();
  expect(reads).toBe(2);
  expect(sends).toBe(0);
}
