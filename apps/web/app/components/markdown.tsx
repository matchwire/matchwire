// biome-ignore-all lint/suspicious/noArrayIndexKey: every node here is re-derived from `text` on each render, so a block or inline part has no identity apart from its position.

import { MARKDOWN_STRONG_PATTERN, parseMarkdownBlocks } from "@matchwire/schema";
import type { ReactNode } from "react";
import { cn } from "./ui/cn";

/**
 * Deliberately small Markdown renderer supporting only level-three headings,
 * unordered-list items, and strong emphasis. Unsupported syntax stays literal.
 * Company introductions, job descriptions, previews, and candidate-facing
 * output share this renderer so preview matches actual exposure. The parser
 * lives in `@matchwire/schema` (`markdown-blocks.ts`) beside the HTML-string
 * renderer the Google JobPosting description uses, so the page and the
 * structured data draw ONE block list.
 */

/** Renders only strong emphasis inline; all other content remains text. */
function inlineNodes(text: string): ReactNode {
  const parts = text.split(MARKDOWN_STRONG_PATTERN);
  return parts.map((part, index) =>
    part === "" ? null : index % 2 === 1 ? <strong key={index}>{part}</strong> : part,
  );
}

export interface MarkdownProps {
  text: string;
  className?: string;
}

export function Markdown({ text, className }: MarkdownProps) {
  const blocks = parseMarkdownBlocks(text);
  return (
    <div className={cn("space-y-2 text-body text-fg", className)} data-testid="markdown-body">
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          return (
            <h3 key={index} className="mt-4 font-semibold text-fg text-title first:mt-0">
              {inlineNodes(block.text)}
            </h3>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={index} className="list-disc space-y-1 pl-5">
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{inlineNodes(item)}</li>
              ))}
            </ul>
          );
        }
        return <p key={index}>{inlineNodes(block.text)}</p>;
      })}
    </div>
  );
}
