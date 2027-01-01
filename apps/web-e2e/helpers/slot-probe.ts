// PROBE (temporary).
// PROBE (temporary): runs inside the browser.
export function collectSlotLabelProbe() {
  const LABEL =
    /\d{1,2}\/\d{1,2}(?:\/\d{4})?\([A-Za-z]{3}\)\d{2}:\d{2}(?:–(?:\d{1,2}\/\d{1,2}(?:\/\d{4})?\([A-Za-z]{3}\))?\d{2}:\d{2})?/;
  const WORST = "12/22/2027(Wed)23:00–12/23/2027(Thu)01:00";
  const WORST_OPEN = "12/22/2027(Wed)23:00";
  const WORD = "Internationalization_Recruiting_Workspace_2026_final_xxxxxxxx";
  const round = (value: number) => Math.round(value * 100) / 100;
  const nameOf = (element: Element) => {
    const ids: string[] = [];
    for (let a: Element | null = element; a !== null && ids.length < 3; a = a.parentElement) {
      const id = a.getAttribute("data-testid");
      if (id !== null) ids.push(id);
    }
    return `${element.tagName.toLowerCase()}[${ids.join(" < ")}]`;
  };
  const contentBox = (element: Element) => {
    const cs = getComputedStyle(element);
    const r = element.getBoundingClientRect();
    const left = r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
    const right = r.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
    return { left, right, width: right - left };
  };
  const widthsIn = (element: Element, texts: readonly string[]) => {
    const span = document.createElement("span");
    span.style.cssText =
      "position:absolute;visibility:hidden;white-space:nowrap;display:inline-block;left:0;top:0";
    element.appendChild(span);
    const out: Record<string, number> = {};
    for (const text of texts) {
      span.textContent = text;
      out[text] = round(span.getBoundingClientRect().width);
    }
    span.remove();
    return out;
  };
  const GLYPHS = [
    ..."0123456789".split("").map((d) => d.repeat(10)),
    "Mon",
    "Tue",
    "Wed",
    "Thu",
    "Fri",
    "Sat",
    "Sun",
    "/",
    "(",
    ")",
    ":",
    "–",
  ];
  const seenFonts = new Set<string>();
  const read = (node: Text, element: Element, text: string) => {
    node.textContent = text;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0);
    const tops = new Set(rects.map((r) => Math.round(r.top)));
    const textRight = Math.max(...rects.map((r) => r.right));
    const textLeft = Math.min(...rects.map((r) => r.left));
    const over: { box: string; by: number; clips: boolean }[] = [];
    const own = contentBox(element);
    if (textRight - own.right > 0.5)
      over.push({
        box: `own ${nameOf(element)}`,
        by: round(textRight - own.right),
        clips: getComputedStyle(element).overflowX !== "visible",
      });
    const edge = Math.max(element.getBoundingClientRect().right, textRight);
    for (
      let a = element.parentElement;
      a !== null && a !== document.documentElement;
      a = a.parentElement
    ) {
      const box = contentBox(a);
      if (edge - box.right > 0.5)
        over.push({
          box: nameOf(a),
          by: round(edge - box.right),
          clips: getComputedStyle(a).overflowX !== "visible",
        });
    }
    return {
      lines: tops.size,
      textWidth: round(textRight - textLeft),
      elementWidth: round(element.getBoundingClientRect().width),
      over: over.slice(0, 4),
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  };
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    const parent = n.parentElement;
    if (parent === null || parent.closest("script,style") !== null) continue;
    if (!LABEL.test(n.textContent ?? "")) continue;
    if (parent.getClientRects().length === 0) continue;
    nodes.push(n as Text);
  }
  const labels = nodes.map((node) => {
    const element = node.parentElement as Element;
    const original = node.textContent ?? "";
    const match = original.match(LABEL);
    const found = match === null ? "" : match[0];
    const cs = getComputedStyle(element);
    const parent = element.parentElement as Element;
    const pcs = getComputedStyle(parent);
    const fontKey = `${cs.fontFamily}|${cs.fontSize}|${cs.fontWeight}|${cs.letterSpacing}`;
    const glyphs = seenFonts.has(fontKey) ? undefined : widthsIn(element, GLYPHS);
    seenFonts.add(fontKey);
    const pieces = widthsIn(element, [
      "12/22/2027(Wed)23:00–",
      "12/22/2027(Wed)23:00",
      "12/22(Wed)23:00–",
      "12/22(Wed)23:00",
    ]);
    const base = read(node, element, original);
    const worst = read(
      node,
      element,
      original.replace(found, found.includes("–") ? WORST : WORST_OPEN),
    );
    const word = read(node, element, WORD);
    node.textContent = original;
    const chain: string[] = [];
    for (
      let a: Element | null = element;
      a !== null && a !== document.body && chain.length < 6;
      a = a.parentElement
    ) {
      const s = getComputedStyle(a);
      chain.push(
        `${nameOf(a)} ${s.display}${s.flexWrap === "wrap" ? "/wrap" : ""} content=${round(contentBox(a).width)} minW=${s.minWidth} ow=${s.overflowWrap} ws=${s.whiteSpace} cls=${(a.getAttribute("class") ?? "").slice(0, 120)}`,
      );
    }
    return {
      element: nameOf(element),
      text: original,
      srOnly: element.getBoundingClientRect().width <= 1,
      fontSize: cs.fontSize,
      display: cs.display,
      padBorder: round(
        parseFloat(cs.paddingLeft) +
          parseFloat(cs.paddingRight) +
          parseFloat(cs.borderLeftWidth) +
          parseFloat(cs.borderRightWidth),
      ),
      parent: `${nameOf(parent)} ${pcs.display}${pcs.flexWrap === "wrap" ? "/wrap" : ""}`,
      parentContentWidth: round(contentBox(parent).width),
      pieces,
      glyphs,
      base,
      worst,
      word,
      chain,
    };
  });
  // The propose form: the overlap buttons are drawn first in it, and no seeded face draws them.
  const forms = [...document.querySelectorAll('input[name="_action"][value="propose-slot"]')].map(
    (input) => {
      const form = input.parentElement as Element;
      const holder = document.createElement("div");
      holder.className = "flex w-full flex-col gap-2";
      const build = (fold: boolean) => {
        holder.innerHTML = "";
        const ul = document.createElement("ul");
        ul.className = "m-0 flex list-none flex-wrap gap-2 p-0";
        const li = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = `coarse-hit-height inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-input border font-sans px-3.5 py-1.5 text-meta leading-control border-border bg-surface text-fg${fold ? " wrap-anywhere" : ""}`;
        li.appendChild(button);
        ul.appendChild(li);
        holder.appendChild(ul);
        return { ul, button };
      };
      form.insertBefore(holder, form.firstChild);
      const readings: Record<string, unknown> = {};
      for (const fold of [false, true]) {
        for (const text of [
          "12/22(Wed)23:00–12/23(Thu)01:00",
          "1/22/2028(Sat)10:00–11:00",
          "12/22/2027(Wed)23:00–12/23/2027(Thu)01:00",
          WORD,
        ]) {
          const { ul, button } = build(fold);
          button.textContent = text;
          const box = contentBox(ul);
          const r = button.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(button);
          const tops = new Set(
            [...range.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)),
          );
          readings[`${fold ? "fold" : "plain"} ${text}`] = {
            rowContent: round(box.width),
            buttonWidth: round(r.width),
            overBy: round(r.right - box.right),
            lines: tops.size,
            fontSize: getComputedStyle(button).fontSize,
            pageOverflow:
              document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        }
      }
      holder.remove();
      return {
        form: nameOf(form),
        visible: form.getClientRects().length > 0,
        formContent: round(contentBox(form).width),
        formDisplay: getComputedStyle(form).display,
        readings,
      };
    },
  );
  return { labels, forms };
}

// PROBE (temporary): runs inside the browser. Draws the markup of places no seeded face draws.
export function collectSlotLabelSims() {
  const WORST = "12/22/2027(Wed)23:00–12/23/2027(Thu)01:00";
  const WORST_OPEN = "12/22/2027(Wed)23:00";
  const WORD = "Internationalization_Recruiting_Workspace_2026_final_xxxxxxxx";
  const BTN =
    "coarse-hit-height inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-input border font-sans px-3.5 py-1.5 text-meta leading-control border-border bg-surface text-fg";
  const round = (value: number) => Math.round(value * 100) / 100;
  const contentBox = (element: Element) => {
    const cs = getComputedStyle(element);
    const r = element.getBoundingClientRect();
    const left = r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
    const right = r.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
    return { left, right, width: right - left };
  };
  const nameOf = (element: Element) =>
    `${element.tagName.toLowerCase()}[${element.getAttribute("data-testid") ?? ""}].${(element.getAttribute("class") ?? "").slice(0, 60)}`;
  const read = (element: Element, text: string) => {
    element.textContent = text;
    const node = element.firstChild as Text;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0);
    const tops = new Set(rects.map((r) => Math.round(r.top)));
    const textRight = Math.max(...rects.map((r) => r.right));
    const edge = Math.max(element.getBoundingClientRect().right, textRight);
    const over: { box: string; by: number; clips: boolean }[] = [];
    const own = contentBox(element);
    if (textRight - own.right > 0.5)
      over.push({ box: "own", by: round(textRight - own.right), clips: false });
    for (
      let a = element.parentElement;
      a !== null && a !== document.documentElement;
      a = a.parentElement
    ) {
      const box = contentBox(a);
      if (edge - box.right > 0.5)
        over.push({
          box: nameOf(a),
          by: round(edge - box.right),
          clips: getComputedStyle(a).overflowX !== "visible",
        });
    }
    return {
      lines: tops.size,
      elementWidth: round(element.getBoundingClientRect().width),
      over: over.slice(0, 3),
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  };
  const first = (selector: string) => {
    for (const element of document.querySelectorAll(selector))
      if (element.getClientRects().length > 0) return element;
    return null;
  };
  const threadHost = () => {
    const section = first('[data-testid="thread-slot-section"]');
    if (section === null) return null;
    const divs = [...section.querySelectorAll(":scope > div.space-y-3")];
    return divs[divs.length - 1] ?? null;
  };
  const staffCardHost = () =>
    first('[data-testid^="decision-schedule-confirm-"]')?.parentElement?.parentElement ?? null;
  const detailHost = () =>
    location.pathname.startsWith("/org/decisions/")
      ? (first("section.rounded-card.p-5")?.parentElement ?? null)
      : null;
  const sims: {
    name: string;
    host: () => Element | null;
    html: string;
    texts: readonly [string, string];
  }[] = [
    {
      name: "thread slot row, plain",
      host: threadHost,
      html: `<ul class="flex list-none flex-col gap-2 p-0"><li class="flex flex-wrap items-center gap-2"><span data-probe class="text-body text-fg">X</span><span class="text-fg-muted text-meta">Proposed</span></li></ul>`,
      texts: [WORST, WORD],
    },
    {
      name: "thread slot row, wrap-anywhere",
      host: threadHost,
      html: `<ul class="flex list-none flex-col gap-2 p-0"><li class="flex flex-wrap items-center gap-2"><span data-probe class="wrap-anywhere text-body text-fg">X</span><span class="text-fg-muted text-meta">Proposed</span></li></ul>`,
      texts: [WORST, WORD],
    },
    {
      name: "thread overlap button, plain",
      host: threadHost,
      html: `<form class="flex flex-wrap items-end gap-3 border-border border-t pt-4"><div class="flex w-full flex-col gap-2"><ul class="m-0 flex list-none flex-wrap gap-2 p-0"><li><button type="button" data-probe class="${BTN}">X</button></li></ul></div></form>`,
      texts: [WORST, WORD],
    },
    {
      name: "thread overlap button, wrap-anywhere",
      host: threadHost,
      html: `<form class="flex flex-wrap items-end gap-3 border-border border-t pt-4"><div class="flex w-full flex-col gap-2"><ul class="m-0 flex list-none flex-wrap gap-2 p-0"><li><button type="button" data-probe class="${BTN} wrap-anywhere">X</button></li></ul></div></form>`,
      texts: [WORST, WORD],
    },
    {
      name: "thread fit note",
      host: threadHost,
      html: `<form class="flex flex-wrap items-end gap-3 border-border border-t pt-4"><p data-probe class="w-full text-fg-muted text-sub">X</p></form>`,
      texts: [`${WORST} is outside the registered availability.`, WORD],
    },
    {
      name: "candidacy timeline sentence",
      host: () => first('[data-testid="candidacy-timeline"] > li'),
      html: `<div><p data-probe class="m-0 mt-0.5 text-body text-fg">X</p></div>`,
      texts: [`Proposed an interview slot: ${WORST}`, WORD],
    },
    {
      name: "staff card cancelled fact",
      host: staffCardHost,
      html: `<p data-probe class="m-0 mt-1 text-fg-muted text-sub">X</p>`,
      texts: [`The interview on ${WORST_OPEN} was cancelled on 12/22/2027.`, WORD],
    },
    {
      name: "engagement rail line",
      host: () =>
        location.pathname.startsWith("/engagements") ||
        first('[data-testid="engagement-timeline"]') !== null
          ? first("section.rounded-card.p-5 > div.mt-3.flex.flex-col.gap-2")
          : null,
      html: `<p data-probe class="m-0 text-fg text-meta">X</p>`,
      texts: [`Interview: ${WORST}`, WORD],
    },
    {
      name: "schedule context list",
      host: detailHost,
      html: `<section class="rounded-card border border-border-soft bg-surface p-5 shadow-card"><ul class="m-0 mt-3 list-none space-y-1 p-0"><li data-probe class="text-fg text-meta">X</li></ul></section>`,
      texts: [WORST, WORD],
    },
    {
      name: "slide-over sentence",
      host: () => first('[data-testid="panel-title"]')?.closest('[role="dialog"]') ?? null,
      html: `<div class="isolate flex flex-col gap-4 p-6"><div><p data-probe class="m-0 text-body text-fg">X</p></div></div>`,
      texts: [`Agreed: ${WORST}, ${WORST}`, WORD],
    },
    {
      name: "calendar sheet line",
      host: () => (location.pathname.endsWith("/calendar") ? document.body : null),
      html: `<div class="border border-border bg-surface p-4 shadow-card fixed inset-x-0 bottom-0 max-h-availability-sheet overflow-auto rounded-t-card"><p data-probe class="m-0 text-meta">X</p></div>`,
      texts: [WORST, WORD],
    },
  ];
  const out = [];
  for (const sim of sims) {
    const host = sim.host();
    if (host === null) continue;
    const holder = document.createElement("div");
    holder.innerHTML = sim.html;
    const root = holder.firstElementChild as Element;
    host.appendChild(root);
    const target = (
      root.matches("[data-probe]") ? root : root.querySelector("[data-probe]")
    ) as Element;
    const cs = getComputedStyle(target);
    const parent = target.parentElement as Element;
    out.push({
      name: sim.name,
      host: nameOf(host),
      hostContent: round(contentBox(host).width),
      parentContent: round(contentBox(parent).width),
      fontSize: cs.fontSize,
      worst: read(target, sim.texts[0]),
      word: read(target, sim.texts[1]),
    });
    root.remove();
  }
  return out;
}
