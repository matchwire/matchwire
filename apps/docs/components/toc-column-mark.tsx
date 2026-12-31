// Reserves the table-of-contents column before the article arrives.
//
// Fumadocs gives the docs grid its table-of-contents
// column through the class `xl:layout:[--fd-toc-width:268px]`, which its
// `layout` variant turns into `#nd-docs-layout:has(...) { --fd-toc-width }`.
// The class sits on `#nd-toc` (or `#nd-toc-placeholder` when a page has no
// headings), and DocsPage renders that element after `</article>`. A page large
// enough to arrive in several chunks is painted before the element exists, in
// a grid with no column, and the article moves once it arrives. This empty
// element carries the same class ahead of the article, so the column is there
// from the first paint. Render it wherever DocsPage renders its table of
// contents: Fumadocs's own default is every page that is not `full`.
//
// If Fumadocs renames the class, the slow-line layout-shift check in
// scripts/delivery-browser.mts goes red.
//
// The same element is where the first paint waits. A browser paints
// what has arrived when its turn comes, and on a slow device that turn comes
// with the header and the sidebar half delivered: the sidebar's logo, the
// search button's parts and the language switch were each drawn short and
// moved a few pixels when the rest came. `<link rel="expect" blocking="render">`
// (React lifts it into `<head>`) holds the first paint until the element it
// names has been parsed, and this one sits after the sidebar and ahead of the
// article. The link is rendered here and nowhere else, so a page without the
// mark never carries it: a link naming an element that never arrives would
// hold the paint until the whole document is in. Browsers that do not know
// `rel="expect"` paint as before.
export const TOC_COLUMN_MARK_ID = "toc-column-mark";

export function TocColumnMark() {
  return (
    <>
      <link rel="expect" href={`#${TOC_COLUMN_MARK_ID}`} blocking="render" />
      <div
        id={TOC_COLUMN_MARK_ID}
        aria-hidden
        className="hidden xl:layout:[--fd-toc-width:268px]"
      />
    </>
  );
}
