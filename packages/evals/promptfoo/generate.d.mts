/** Type surface of `generate.mjs` for the vitest suite (the file stays plain JS for Promptfoo). */
import type { StructuredOutputSeam } from "@matchwire/agent";

export declare function schemaForLane(task: string): StructuredOutputSeam["schema"] | undefined;

export interface GenerationResult {
  output?: string;
  error?: string;
  tokenUsage?: { prompt: number; completion: number; total: number; numRequests: number };
}

export default class ProductCallProvider {
  id(): string;
  callApi(prompt: string, context: { vars: Record<string, unknown> }): Promise<GenerationResult>;
}
