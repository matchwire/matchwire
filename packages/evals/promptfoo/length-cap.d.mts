/** Type surface of `length-cap.mjs` for the vitest suite (the file stays plain JS for Promptfoo). */
export declare function lengthCap(max: number): {
  type: "javascript";
  value: (output: string) => boolean;
  metric: string;
};
