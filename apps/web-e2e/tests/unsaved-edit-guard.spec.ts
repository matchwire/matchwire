import { expect, type Dialog, type Locator, type Page, test } from "@playwright/test";
import { createDraft } from "../helpers/job-editor";
import { signInBoth } from "../helpers/session";

const LEAVE_CONFIRM = "You have unsaved changes. Leave this page?";

/** Every dialog the page raises, with the verdict the walk set for it. */
class DialogLog {
  readonly messages: string[] = [];
  verdict: "dismiss" | "accept" = "dismiss";
  constructor(page: Page) {
    page.on("dialog", async (dialog: Dialog) => {
      this.messages.push(dialog.message());
      if (this.verdict === "accept") await dialog.accept();
      else await dialog.dismiss();
    });
  }
}

interface Face {
  name: string;
  url: string;
  /** Put an unsaved edit on the face (distinct per round, so a refill after the save is a change); returns the control whose text must survive a dismissed leave. */
  edit: (page: Page, round: number) => Promise<Locator>;
  chip: (page: Page) => Locator;
  /** The router navigation away from the face (a `<Link>`). */
  leave: (page: Page) => Locator;
  leaveUrl: RegExp;
  /** Save the edit; resolves once the completion toast says so. */
  save: (page: Page) => Promise<void>;
}

test("Editing warns on leave, keeps input on dismissal and stops warning after save (AC12)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInBoth(page);
  const jobId = await createDraft(page, "Unsaved changes engineer");
  const faces: Face[] = [
    {
      name: "brief",
      url: `/jobs/${jobId}/brief`,
      edit: async (p, round) => {
        await p.getByTestId("posting-probation").selectOption("exists");
        const field = p.getByTestId("posting-probation-detail");
        await field.fill(`Three months (same terms)${round}`);
        return field;
      },
      chip: (p) => p.getByTestId("job-head-editing"),
      leave: (p) => p.getByTestId("job-tab-overview"),
      leaveUrl: new RegExp(`/jobs/${jobId}$`),
      save: async (p) => {
        await p.getByTestId("posting-save").click();
        await expect(p.getByTestId("toast").filter({ hasText: "Saved" })).toBeVisible();
      },
    },
  ];
  const dialogs = new DialogLog(page);

  for (const face of faces) {
    await test.step(face.name, async () => {
      await page.goto(face.url);
      await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
      await expect(face.chip(page)).toBeHidden();
      const seen = dialogs.messages.length;

      // An unsaved edit: the chip, then the question — dismissed, the page and the text stay.
      const field = await face.edit(page, 1);
      const typed = await field.inputValue();
      await expect(face.chip(page)).toHaveText("Editing");

      // The settings modal is laid over the page, not a leave: opening it,
      // switching a tab and closing it ask nothing and keep the text.
      await page.getByTestId("shell-context-trigger").click();
      await page.getByTestId("shell-settings").click();
      const settings = page.getByTestId("settings-modal");
      await expect(settings).toBeVisible();
      const otherTab = page.getByTestId("settings-tablist").getByRole("tab").nth(1);
      await otherTab.click();
      await expect(otherTab).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Escape");
      await expect(settings).toBeHidden();
      expect(dialogs.messages).toHaveLength(seen);
      await expect(field).toHaveValue(typed);
      await expect(face.chip(page)).toHaveText("Editing");

      dialogs.verdict = "dismiss";
      await face.leave(page).click();
      await expect.poll(() => dialogs.messages.length).toBe(seen + 1);
      expect(dialogs.messages[seen]).toBe(LEAVE_CONFIRM);
      await expect(page).toHaveURL(new RegExp(`${face.url.replace(/\//g, "\\/")}$`));
      await expect(field).toHaveValue(typed);
      await expect(face.chip(page)).toHaveText("Editing");

      // Accepted, the navigation goes through. Wait for the face to unmount,
      // not only for the URL: the router moves the URL before React commits
      // the next tree, and a document navigation inside that gap would still
      // meet the leaving face's beforeunload guard.
      dialogs.verdict = "accept";
      await face.leave(page).click();
      await expect.poll(() => dialogs.messages.length).toBe(seen + 2);
      await expect(page).toHaveURL(face.leaveUrl);
      await expect(field).toHaveCount(0);

      // Back, edit again and save: the chip clears and the same navigation asks nothing.
      await page.goto(face.url);
      await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
      await face.edit(page, 2);
      await expect(face.chip(page)).toHaveText("Editing");
      await face.save(page);
      await expect(face.chip(page)).toBeHidden();
      dialogs.verdict = "dismiss";
      await face.leave(page).click();
      await expect(page).toHaveURL(face.leaveUrl);
      expect(dialogs.messages).toHaveLength(seen + 2);
    });
  }
});
