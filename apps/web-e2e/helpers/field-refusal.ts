import { expect, type Locator } from "@playwright/test";

/**
 * The field's refusal as the person meets it (D-216 (g), D-215): the one
 * `role="alert"` under the field with the catalog's sentence in the SCREEN's
 * language, reached through `aria-describedby`, the control `aria-invalid`,
 * and the form past native validation (`noValidate`). An EMPTY value also
 * has no browser sentence at all (no native `required`); a shapeless or
 * too-short value (`type="email"`, `minLength`) still carries the browser's
 * own, which `noValidate` keeps off the screen — the person reads only the
 * sentence under the field. `focused: false` is the arrival the form's
 * summary takes instead (D-215 (a)) or the action's answer, which moves
 * nothing.
 */
export async function expectFieldRefusal(
  input: Locator,
  error: Locator,
  sentence: string,
  options: { focused?: boolean; empty?: boolean } = {},
): Promise<void> {
  await expect(error).toBeVisible();
  await expect(error).toHaveAttribute("role", "alert");
  await expect(error).toHaveText(sentence);
  await expect(input).toHaveAttribute("aria-invalid", "true");
  const errorId = await error.getAttribute("id");
  expect(errorId).not.toBeNull();
  expect(((await input.getAttribute("aria-describedby")) ?? "").split(" ")).toContain(errorId);
  if (options.empty !== false) await expect(input).toHaveJSProperty("validationMessage", "");
  await expect(input.locator("xpath=ancestor::form")).toHaveJSProperty("noValidate", true);
  if (options.focused !== false) await expect(input).toBeFocused();
}
