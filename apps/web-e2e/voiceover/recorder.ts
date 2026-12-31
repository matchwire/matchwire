/**
 * Runs inside the page (Playwright `addInitScript`): a time-stamped record of
 * the keys that reached the page, the presses, where focus went, and the
 * announcing nodes, dialogs and toast boxes that entered or left. Read back as
 * `window.__walk` before the page navigates.
 */
export function installRecorder(): void {
  const holder = window as unknown as { __walk?: unknown[] };
  if (holder.__walk !== undefined) return;
  const log: unknown[] = [];
  holder.__walk = log;
  const at = (): number => performance.timeOrigin + performance.now();
  const name = (target: EventTarget | null): string => {
    if (!(target instanceof Element)) return "";
    const role = target.getAttribute("role");
    return (
      target.getAttribute("data-testid") ??
      `${target.tagName.toLowerCase()}${role === null ? "" : `[${role}]`}`
    );
  };
  for (const type of ["keydown", "keyup"] as const) {
    addEventListener(type, (event) => log.push({ t: at(), kind: type, key: event.key }), true);
  }
  addEventListener(
    "click",
    (event) =>
      log.push({ t: at(), kind: "click", target: name(event.target), trusted: event.isTrusted }),
    true,
  );
  addEventListener(
    "focusin",
    (event) => log.push({ t: at(), kind: "focus", target: name(event.target) }),
    true,
  );

  const LIVE = '[role="alert"],[role="status"],[aria-live]';
  const WATCHED = `${LIVE},[role="dialog"],[role="menu"],[data-testid="toast"]`;
  const note = (kind: string, element: Element): void => {
    log.push({
      t: at(),
      kind,
      target: name(element),
      role: element.getAttribute("role") ?? "",
      live: element.getAttribute("aria-live") ?? "",
      hidden: element.closest('[aria-hidden="true"]') !== null,
      text: (element.textContent ?? "").trim().slice(0, 300),
    });
  };
  const sweep = (kind: string, node: Node): void => {
    if (!(node instanceof Element)) return;
    if (node.matches(WATCHED)) note(kind, node);
    for (const inner of node.querySelectorAll(WATCHED)) note(kind, inner);
  };
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) sweep("in", node);
      for (const node of record.removedNodes) sweep("out", node);
      const host = record.target instanceof Element ? record.target : record.target.parentElement;
      const region = host?.closest(LIVE);
      if (region !== null && region !== undefined && record.addedNodes.length > 0)
        note("change", region);
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
}
