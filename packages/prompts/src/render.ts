export type PromptVars = Record<string, string>;

/**
 * Render a `{{key}}` template against `vars`. Throws if a referenced key is
 * missing — a prompt is a contract, not a place for silent blanks.
 */
export function renderPrompt(template: string, vars: PromptVars): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key: string) => {
    const value = vars[key];
    if (value === undefined) {
      throw new Error(`renderPrompt: missing variable "${key}"`);
    }
    return value;
  });
}
