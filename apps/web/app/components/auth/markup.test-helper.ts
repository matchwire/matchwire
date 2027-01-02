/**
 * Reads one element of server-rendered markup as a small element tree, so a
 * test can hold who is whose child and in which order, and not only that the
 * pieces appear somewhere in the string.
 */
export interface MarkupElement {
  tag: string;
  classes: string[];
  /** The element's own text, descendants' included. */
  text: string;
  children: MarkupElement[];
}

const TAG = /<(\/)?([a-zA-Z][\w-]*)([^>]*?)(\/)?>/g;

export function elementByTestId(markup: string, testId: string): MarkupElement {
  const marker = `data-testid="${testId}"`;
  const at = markup.indexOf(marker);
  if (at === -1) throw new Error(`no element with ${marker}`);
  if (markup.indexOf(marker, at + 1) !== -1)
    throw new Error(`more than one element with ${marker}`);
  const start = markup.lastIndexOf("<", at);
  const root: MarkupElement = { tag: "", classes: [], text: "", children: [] };
  const open: MarkupElement[] = [root];
  TAG.lastIndex = start;
  let cursor = start;
  for (let match = TAG.exec(markup); match !== null; match = TAG.exec(markup)) {
    const [whole, closing, tag = "", attributes = "", selfClosing] = match;
    const text = markup.slice(cursor, match.index);
    for (const element of open) element.text += text;
    cursor = match.index + whole.length;
    if (closing === undefined) {
      const element: MarkupElement = {
        tag,
        classes: (attributes.match(/\sclass="([^"]*)"/)?.[1] ?? "").split(" ").filter(Boolean),
        text: "",
        children: [],
      };
      open.at(-1)?.children.push(element);
      if (selfClosing === undefined) open.push(element);
    } else {
      open.pop();
    }
    if (open.length === 1) break;
  }
  const [element] = root.children;
  if (element === undefined || open.length !== 1) throw new Error(`unbalanced markup at ${marker}`);
  return element;
}

/** Every class the element and its descendants wear. */
export function classesWithin(element: MarkupElement): string[] {
  return [...element.classes, ...element.children.flatMap(classesWithin)];
}
