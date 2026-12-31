/** Type surface of `tests.mjs` for the TypeScript that imports it (the file stays plain JS for Promptfoo). */
export interface PromptfooCase {
  description: string;
  vars: Record<string, unknown>;
  assert: unknown[];
}
declare const cases: PromptfooCase[];
export default cases;
