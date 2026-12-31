import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

/** Every element under `node` in document order, `node` itself excluded. */
export function elements(node: Node | undefined): Element[] {
  if (node === undefined || !("childNodes" in node)) return [];
  return node.childNodes.flatMap((child) =>
    isElement(child) ? [child, ...elements(child)] : elements(child),
  );
}

/** The element children of `node`, text skipped. */
export function childElements(node: Node | undefined): Element[] {
  if (node === undefined || !("childNodes" in node)) return [];
  return node.childNodes.filter(isElement);
}

/** The tags of the element children of `node`: its shape, whatever it says. */
export function childTags(node: Node | undefined): string[] {
  return childElements(node).map(({ tagName }) => tagName);
}

export function attr(element: Element | undefined, name: string): string | undefined {
  return element?.attrs.find((entry) => entry.name === name)?.value;
}

/** The class list of `element`; empty when it has none or was not drawn. */
export function classes(element: Element | undefined): string[] {
  return attr(element, "class")?.split(/\s+/).filter(Boolean) ?? [];
}

export function byTestId(root: Node, testId: string): Element | undefined {
  return elements(root).find((element) => attr(element, "data-testid") === testId);
}

/** The element that directly holds the one carrying `testId`. */
export function parentOfTestId(root: Node, testId: string): Element | undefined {
  const parent = byTestId(root, testId)?.parentNode;
  return parent !== undefined && parent !== null && isElement(parent) ? parent : undefined;
}

/**
 * Every run of text under `node`, in document order, the choices of a select
 * left out; empty when it was not drawn, so a pin over an undrawn face fails.
 */
export function texts(node: Node | undefined): string[] {
  if (node === undefined || node.nodeName === "option") return [];
  if (node.nodeName === "#text") {
    const value = (node as DefaultTreeAdapterTypes.TextNode).value.trim();
    return value === "" ? [] : [value];
  }
  return "childNodes" in node ? node.childNodes.flatMap(texts) : [];
}

/** The `texts` of the box that directly holds the page's h1, the heading included. */
export function headingBoxTexts(markup: string): string[] {
  const heading = elements(parseFragment(markup)).find(({ tagName }) => tagName === "h1");
  return texts(heading?.parentNode ?? undefined);
}

/** The tags of what stands level with the page's title, the title's own header included. */
export function tagsBesideTitle(markup: string): string[] {
  const title = elements(parseFragment(markup)).find(
    (node) => node.tagName === "header" && elements(node).some(({ tagName }) => tagName === "h1"),
  );
  return childTags(title?.parentNode ?? undefined);
}

/** The `texts` of `regionId` around its list: those inside `listId` left out. */
export function textsAroundList(markup: string, regionId: string, listId: string): string[] {
  const region = byTestId(parseFragment(markup), regionId);
  const list = region && byTestId(region, listId);
  if (list === undefined) return [];
  list.childNodes = [];
  return texts(region);
}

/** The `texts` from the page's h1 down to its first form; empty without a form. */
export function textsAboveForm(markup: string): string[] {
  const head = /<h1\b.*?(?=<form\b)/s.exec(markup)?.[0] ?? "";
  return texts(parseFragment(head));
}
