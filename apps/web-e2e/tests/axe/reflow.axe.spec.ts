import hans from "../../../web/app/locales/zh-Hans/jobs.json" with { type: "json" };
import hant from "../../../web/app/locales/zh-Hant/jobs.json" with { type: "json" };
import { expect, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { pinLocale } from "../../helpers/entrance-catalog";
import {
  BOX_CONTENT_STOP_EXEMPTIONS,
  type BoxContents,
  collectBoxContents,
  collectPageMetrics,
  collectPlantedSurroundings,
  collectReflowGeometry,
  collectSwitchTable,
  contentWiderThanBox,
  elementsPastRightEdge,
  fineUndersizedTargets,
  ONE_LINE_BUTTON_ROWS,
  type OneLineButtonReading,
  oneLineButtonProblems,
  overlappingVisibleTargets,
  pageOverflowPx,
  PLANTED_WORD,
  PLANTED_WORD_ROWS,
  PLANTED_WORD_VIEWPORT,
  PLANTED_WORD_WIDE_VIEWPORT,
  plantedBesideProblems,
  plantedWordProblems,
  plantUnbrokenWord,
  bandWidthTableProblems,
  collectMediaSwitchWidths,
  collectOneLineButtons,
  REFLOW_BAND_RANGE,
  REFLOW_BAND_STOP_HEIGHT,
  REFLOW_BAND_WIDTHS,
  REFLOW_STOP_EXEMPTIONS,
  REFLOW_VIEWPORTS,
  type ReflowGeometry,
  type ReflowStop,
  reflowStopExemption,
  staleReflowStopExemptions,
  SWITCH_TABLE_ROWS,
  type SwitchTableReading,
  switchTableProblems,
  TEXT_SPACING_CSS,
} from "../../helpers/reflow-geometry";
import {
  EDGE_BAND_TOLERANCE_PX,
  FINE_TARGET_EXEMPTIONS,
  FINE_TARGET_MIN_PX,
  PRESSABLE_TARGET_SELECTOR,
  REPAIRED_TARGET_SELECTORS,
  reExemptedTargets,
  staleExemptionsOnFace,
} from "../../helpers/target-size";
import {
  collectSelectTexts,
  type SelectTextReading,
  selectTextProblems,
} from "../../helpers/typed-value-fold";
import {
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
  VRT_STABLE_SCAN_TARGETS,
  type VrtStableRealm,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

const LOCALES = ["ja", "zh-Hans", "zh-Hant", "en"] as const;
const COLLECTOR_INPUT = {
  pressable: PRESSABLE_TARGET_SELECTOR,
  exemptions: FINE_TARGET_EXEMPTIONS.map((row) => row.selector),
  repaired: REPAIRED_TARGET_SELECTORS.join(", "),
  bandTolerance: EDGE_BAND_TOLERANCE_PX,
};

interface Measurement {
  readonly locale: (typeof LOCALES)[number];
  readonly width: number;
  readonly spacing: "plain" | "wide";
  readonly geometry: ReflowGeometry;
  readonly contents: BoxContents;
  readonly selects: SelectTextReading[];
  /** Read only on a face `SWITCH_TABLE_ROWS` names. */
  readonly switchTable: SwitchTableReading | undefined;
  /** Read only on a face `ONE_LINE_BUTTON_ROWS` names: one list a row. */
  readonly oneLineButtons: OneLineButtonReading[][] | undefined;
}

for (const realm of Object.keys(VRT_STABLE_REALMS) as VrtStableRealm[]) {
  test.describe(realm, () => {
    for (const target of VRT_STABLE_SCAN_TARGETS.filter((entry) => entry.realm === realm)) {
      test(`${target.id} fits horizontally with 24px targets at 320–1440 in ja/en with wider letter spacing`, async ({
        browser,
      }, testInfo) => {
        const theme = themeForProject(testInfo.project.name);
        const viewport = viewportForProject(testInfo.project.name);
        test.skip(
          theme === "dark",
          "Only light projects measure geometry because theme has no effect",
        );
        test.skip(
          viewport !== "desktop",
          "The desktop project measures all four widths in sequence",
        );
        test.setTimeout(120_000);
        const context = await browser.newContext({
          ...vrtProjectUse({ viewport, theme }),
          storageState: VRT_STABLE_REALMS[realm].storageState,
          baseURL: `http://localhost:${E2E_PORT}`,
          locale: "ja-JP",
          timezoneId: "Asia/Tokyo",
        });
        const page = await context.newPage();
        const measurements: Measurement[] = [];
        const switchRow = SWITCH_TABLE_ROWS.find((row) => row.face === target.id);
        const buttonRows = ONE_LINE_BUTTON_ROWS.filter((row) => row.face === target.id);
        try {
          const locales = target.id === "staff-jobs-open" ? LOCALES : (["ja", "en"] as const);
          for (const locale of locales) {
            const chinese = locale === "zh-Hans" || locale === "zh-Hant";

            await pinLocale(context, `http://localhost:${E2E_PORT}`, locale);
            await openStableTarget(page, theme, target);
            await expect(page.locator("html")).toHaveAttribute("lang", locale);
            if (chinese) {
              const labels = locale === "zh-Hans" ? hans.list : hant.list;
              for (const [tab, label] of [
                ["open", labels.tabOpen],
                ["draft", labels.tabDraft],
                ["closed", labels.tabClosed],
              ] as const) {
                await expect(page.getByTestId(`jobs-tab-${tab}`)).toContainText(label);
              }
            }
            for (const spacing of ["plain", "wide"] as const) {
              if (spacing === "wide") await page.addStyleTag({ content: TEXT_SPACING_CSS });
              // REFLOW_BAND_WIDTHS covers layout changes between the fixed viewports.
              // Reuse the open page so a fresh load cannot hide a resize failure.
              const bandStops =
                locale === "en" && spacing === "wide"
                  ? REFLOW_BAND_WIDTHS.map((width) => ({ width, height: REFLOW_BAND_STOP_HEIGHT }))
                  : [];
              const sizes = chinese ? [REFLOW_VIEWPORTS[0]] : [...REFLOW_VIEWPORTS, ...bandStops];
              for (const size of sizes) {
                await page.setViewportSize(size);
                await page.evaluate(() => document.fonts.ready.then(() => undefined));
                const geometry = await page.evaluate(collectReflowGeometry, COLLECTOR_INPUT);
                const contents = await page.evaluate(collectBoxContents, ["body"]);
                const switchTable =
                  switchRow === undefined
                    ? undefined
                    : await page.evaluate(collectSwitchTable, switchRow.testId);
                const oneLineButtons =
                  buttonRows.length === 0
                    ? undefined
                    : await page.evaluate(collectOneLineButtons, buttonRows);
                // Last at the stop: the reading shows each long option in its select and puts the chosen one back.
                const selects = await page.evaluate(collectSelectTexts, ["body"]);
                measurements.push({
                  locale,
                  width: size.width,
                  spacing,
                  geometry,
                  contents,
                  switchTable,
                  oneLineButtons,
                  selects,
                });
              }
            }
            // The band-width table answers to the stylesheet: one face reads
            // the switching widths off the page it has open.
            if (locale === "ja" && target.id === VRT_STABLE_SCAN_TARGETS[0]?.id) {
              const reading = await page.evaluate(collectMediaSwitchWidths, {
                ...REFLOW_BAND_RANGE,
                height: REFLOW_BAND_STOP_HEIGHT,
              });
              await testInfo.attach("media-switch-widths.json", {
                body: JSON.stringify(reading, null, 2),
                contentType: "application/json",
              });
              expect
                .soft(
                  bandWidthTableProblems(reading),
                  "REFLOW_BAND_WIDTHS against the widths the stylesheet switches at",
                )
                .toEqual([]);
            }
          }
          // PROBE (temporary): the slot labels on this face, with the worst label planted.
          for (const size of [
            PLANTED_WORD_VIEWPORT,
            ...REFLOW_BAND_WIDTHS.map((width) => ({ width, height: REFLOW_BAND_STOP_HEIGHT })),
          ]) {
            await page.setViewportSize(size);
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            const slotProbe = await page.evaluate(collectSlotLabelProbe);
            const sims = await page.evaluate(collectSlotLabelSims);
            if (size.width === PLANTED_WORD_VIEWPORT.width) {
              console.log(`SLOTPROBE ${target.id} ${JSON.stringify(slotProbe)}`);
              console.log(`SLOTSIMS ${target.id} ${JSON.stringify(sims)}`);
            } else {
              const overLabels = slotProbe.labels
                .filter((label) => label.worst.over.length > 0)
                .map((label) => ({
                  element: label.element,
                  worst: label.worst,
                  parentContentWidth: label.parentContentWidth,
                }));
              const overSims = sims.filter((sim) => sim.worst.over.length > 0);
              console.log(
                `SLOTBAND ${target.id} ${size.width} ${JSON.stringify({ overLabels, overSims, sims: sims.map((sim) => `${sim.name}:${sim.hostContent}`) })}`,
              );
            }
          }
          // The planted word: the page is still open in en with the override.
          const planted = PLANTED_WORD_ROWS.filter((row) => row.face === target.id);
          if (planted.length > 0) {
            await page.setViewportSize(PLANTED_WORD_VIEWPORT);
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            const lines = await page.evaluate(plantUnbrokenWord, {
              rows: planted.map((row) => ({ testId: row.testId, prefix: row.prefix })),
              word: PLANTED_WORD,
            });
            expect
              .soft(
                plantedWordProblems(planted, lines),
                `${target.id} en ${PLANTED_WORD_VIEWPORT.width}px +spacing, planted word: rows that did not hold`,
              )
              .toEqual([]);
            // A face with a `wide` row is read at the desktop width too, the words still planted.
            const widths = planted.some((row) => row.wide === true)
              ? [PLANTED_WORD_VIEWPORT, PLANTED_WORD_WIDE_VIEWPORT]
              : [PLANTED_WORD_VIEWPORT];
            for (const size of widths) {
              await page.setViewportSize(size);
              await page.evaluate(() => document.fonts.ready.then(() => undefined));
              const at = `${target.id} en ${size.width}px +spacing, planted word`;
              const contents = await page.evaluate(collectBoxContents, ["body"]);
              expect
                .soft(contentWiderThanBox(contents.wider), `${at}: content wider than its box`)
                .toEqual([]);
              expect
                .soft(
                  pageOverflowPx(await page.evaluate(collectPageMetrics)),
                  `${at}: page overflow px (scrollWidth - offsetWidth)`,
                )
                .toBeLessThanOrEqual(1);
              // A row that names its vessel: inside it, clear of its neighbours, not cut.
              const beside = planted.flatMap((row) =>
                row.beside !== undefined && (size === PLANTED_WORD_VIEWPORT || row.wide === true)
                  ? [{ ...row, beside: row.beside }]
                  : [],
              );
              if (beside.length > 0) {
                const surroundings = await page.evaluate(collectPlantedSurroundings, {
                  rows: beside.map((row) => ({
                    testId: row.testId,
                    prefix: row.prefix,
                    beside: row.beside,
                  })),
                  word: PLANTED_WORD,
                });
                expect
                  .soft(
                    plantedBesideProblems(beside, surroundings),
                    `${at}: a named element outside its vessel, over a neighbour or cut`,
                  )
                  .toEqual([]);
              }
            }
          }
          await testInfo.attach(`${target.id}-reflow.json`, {
            body: JSON.stringify(measurements, null, 2),
            contentType: "application/json",
          });
          const redStops: ReflowStop[] = [];
          const widerStops: ReflowStop[] = [];
          for (const {
            locale,
            width,
            spacing,
            geometry,
            contents,
            switchTable,
            oneLineButtons,
            selects,
          } of measurements) {
            const at = `${target.id} ${locale} ${width}px ${spacing === "wide" ? "+spacing" : ""}`;
            const stop: ReflowStop = { face: target.id, locale, width, spacing };
            const overflow = pageOverflowPx(geometry.page);
            const pastEdge = elementsPastRightEdge(geometry.edge, geometry.page);
            if (overflow > 1 || pastEdge.length > 0) redStops.push(stop);
            // A stop an exemption row owns keeps its two overflow readings off
            // the verdict; the row goes stale the moment the stop turns green.
            const exemption = reflowStopExemption(REFLOW_STOP_EXEMPTIONS, stop);
            if (exemption === undefined) {
              expect
                .soft(overflow, `${at}: page overflow px (scrollWidth - offsetWidth)`)
                .toBeLessThanOrEqual(1);
              expect.soft(pastEdge, `${at}: visible elements past the right edge`).toEqual([]);
            }
            expect
              .soft(
                fineUndersizedTargets(geometry.targets, FINE_TARGET_MIN_PX),
                `${at}: fine targets under ${FINE_TARGET_MIN_PX}px without the spacing exception`,
              )
              .toEqual([]);
            expect
              .soft(
                overlappingVisibleTargets(geometry.targets),
                `${at}: visible hit boxes that cross`,
              )
              .toEqual([]);
            expect
              .soft(
                reExemptedTargets(geometry.targets, FINE_TARGET_EXEMPTIONS),
                `${at}: exempt targets that are repaired kinds`,
              )
              .toEqual([]);
            if (switchRow !== undefined && switchTable !== undefined) {
              expect
                .soft(
                  switchTableProblems(switchRow, switchTable),
                  `${at}: a table of switches wider than its box, or a switch off its line`,
                )
                .toEqual([]);
            }
            for (const [index, row] of buttonRows.entries()) {
              expect
                .soft(
                  oneLineButtonProblems(row, oneLineButtons?.[index] ?? []),
                  `${at}: a short button off one line, or off its place in a row that wraps`,
                )
                .toEqual([]);
            }
            expect
              .soft(
                selectTextProblems(selects),
                `${at}: a closed select that does not draw an option whole`,
              )
              .toEqual([]);
            // Reading 5 has its own stop table: a row keeps this one reading
            // off the verdict, and readings 1 to 4 above are judged regardless.
            const wider = contentWiderThanBox(contents.wider);
            if (wider.length > 0) widerStops.push(stop);
            if (reflowStopExemption(BOX_CONTENT_STOP_EXEMPTIONS, stop) === undefined) {
              expect.soft(wider, `${at}: content wider than its box`).toEqual([]);
            }
          }
          expect
            .soft(
              staleReflowStopExemptions(target.id, widerStops, BOX_CONTENT_STOP_EXEMPTIONS),
              `${target.id}: stale box-content stop exemption rows on this face`,
            )
            .toEqual([]);
          expect
            .soft(
              staleReflowStopExemptions(target.id, redStops, REFLOW_STOP_EXEMPTIONS),
              `${target.id}: stale reflow stop exemption rows on this face`,
            )
            .toEqual([]);
          // A row declared on this face must match at some stop of the walk;
          // one that matches nowhere is stale.
          const matchedAnywhere = measurements.flatMap((entry) => entry.geometry.targets);
          expect
            .soft(
              staleExemptionsOnFace(target.id, matchedAnywhere, FINE_TARGET_EXEMPTIONS),
              `${target.id}: stale fine exemption rows on this face`,
            )
            .toEqual([]);
        } finally {
          await context.close();
        }
      });
    }
  });
}

// PROBE (temporary): runs inside the browser.
function collectSlotLabelProbe() {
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
function collectSlotLabelSims() {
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
        first('[data-testid="engagement-view-thread"], [data-testid="engagement-back-home"]')
          ?.parentElement ?? null,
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
