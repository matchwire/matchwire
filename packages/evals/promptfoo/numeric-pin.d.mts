/** Type surface of `numeric-pin.mjs` for the vitest suite (the file stays plain JS for Promptfoo). */
export declare function hasDigit(text: string): boolean;
export declare function normalizeNumerals(text: string): string;
export declare function containsNumericPin(output: string, phrase: string): boolean;
export type DeterministicPin =
  | { type: "icontains"; value: string }
  | { type: "javascript"; value: (output: string) => boolean; metric: string };
export declare function deterministicPin(phrase: string): DeterministicPin;
