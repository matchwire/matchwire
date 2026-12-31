/** Type surface of `prompt.mjs` for the vitest suite (the file stays plain JS for Promptfoo). */
declare const prompt: (ctx: { vars: Record<string, unknown> }) => string;
export default prompt;
