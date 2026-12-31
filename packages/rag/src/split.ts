export interface SplitOptions {
  /** Positive integer target in UTF-16 code units. Default 512. */
  size?: number;
}

const SEPARATORS = ["\n\n", "\n", ". ", " "] as const;

/**
 * Prefer the coarsest separator that fits (paragraph → line → sentence → word).
 * Only a surrogate pair at size one may exceed the target.
 */
export function splitText(text: string, options: SplitOptions = {}): string[] {
  const size = options.size ?? 512;
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError("Chunk size must be a positive integer");
  }
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= size) return [trimmed];
  return splitRecursive(trimmed, SEPARATORS, size);
}

function fixedSizeSlices(text: string, size: number) {
  const slices: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + size, text.length);
    // A supplementary code point starting at the last unit straddles the cut.
    if ((text.codePointAt(end - 1) ?? 0) > 0xffff) {
      end += size === 1 ? 1 : -1;
    }
    slices.push(text.slice(start, end));
    start = end;
  }
  return slices;
}

function splitRecursive(text: string, separators: readonly string[], size: number): string[] {
  if (text.length <= size) return [text];

  const separator = separators[0];
  if (separator === undefined) {
    return fixedSizeSlices(text, size);
  }

  const rest = separators.slice(1);
  const chunks: string[] = [];
  let current = "";
  for (const part of text.split(separator)) {
    const candidate = current ? `${current}${separator}${part}` : part;
    if (candidate.length <= size) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    if (part.length > size) {
      chunks.push(...splitRecursive(part, rest, size));
    } else {
      current = part;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
