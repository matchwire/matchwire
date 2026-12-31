// TYPE-ONLY: `tool-error` loads `@matchwire/rag`, which captures env at import.
import type { ToolErrorPayload } from "../tool-error";

/** A wrapper refusal as it crosses the wire, pinned whole: the prose, then the envelope as JSON without indentation. */
export function refusalResult(text: string, error: ToolErrorPayload) {
  return {
    isError: true,
    content: [
      { type: "text", text },
      { type: "text", text: JSON.stringify({ error }) },
    ],
  };
}
