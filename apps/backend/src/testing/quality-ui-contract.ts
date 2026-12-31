import assert from "node:assert/strict";
import { z } from "zod";
import { CANDIDATE_DECISION_KINDS } from "@matchwire/schema";
export const locatorSchema = z
  .array(
    z.strictObject({
      by: z.enum(["role", "label"]),
      role: z.string().max(40),
      name: z.string().max(2000),
      exact: z.boolean().optional(),
    }),
  )
  .min(1)
  .max(4);
export type SemanticLocator = z.infer<typeof locatorSchema>;

export const UI_MANIFEST = "80a7dabfcd14a49077f4e8069ca41f902db1c6d27755a9b85e83cb546cb47807";
const empty = z.strictObject({}),
  target = z.string().min(1).max(80);
export const inputs = {
  browser_snapshot: empty,
  browser_navigate_back: empty,
  browser_navigate: z.strictObject({ url: z.string().min(1).max(2000) }),
  browser_click: z.strictObject({ target }),
  browser_type: z.strictObject({ target, text: z.string().max(4000) }),
  browser_press_key: z.strictObject({
    key: z.enum([
      "Enter",
      "Tab",
      "Escape",
      "Backspace",
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "Home",
      "End",
    ]),
  }),
  browser_wait_for: z.strictObject({ time: z.number().positive().max(2) }),
};
export type UiTool = keyof typeof inputs;
export type UiPhase =
  | "input"
  | "page"
  | "navigation"
  | "target"
  | "target_token"
  | "target_navigation"
  | "target_semantic"
  | "locator"
  | "dispatch"
  | "private_output"
  | "result"
  | "observation";
export type UiAction = {
  tool: UiTool;
  args: Record<string, unknown>;
  target?: SemanticLocator;
  entity?: string;
  refusal?: { reason: "stale_target"; snapshot: number; index: number };
};
export function bindUiPath(path: string, thread: string, job?: string, candidacy?: string) {
  for (const [token, value] of [
    ["{thread}", thread],
    ["{job}", job],
    ["{candidacy}", candidacy],
  ]) {
    assert.ok(token);
    if (path.includes(token)) {
      assert.ok(value);
      path = path.replaceAll(token, value);
    }
  }
  return path;
}
function validateLogicalPath(path: string) {
  assert.ok(path.startsWith("/") && !path.startsWith("//"));
  assert.equal(
    uiPath(
      bindUiPath(path, "bound", "job", "candidacy"),
      "http://example.invalid",
      "bound",
      "job",
      "http://example.invalid",
      "candidacy",
    ),
    path,
  );
}
/** Document identity for an already validated logical location; replay retains its fragment. */
export function uiDocumentPath(path: string): string {
  const url = new URL(path, "http://example.invalid");
  return decodeURIComponent(url.pathname) + url.search;
}
export function validateUiAction(action: UiAction) {
  assert.ok(Object.hasOwn(inputs, action.tool));
  const targeted = ["browser_click", "browser_type"].includes(action.tool);
  if (targeted) assert.ok(!Object.hasOwn(action.args, "target"));
  assert.equal(Boolean(action.target || action.refusal), targeted);
  if (action.refusal) {
    assert.ok(!action.target && !action.entity);
    assert.equal(action.refusal.reason, "stale_target");
    assert.ok(
      Number.isSafeInteger(action.refusal.snapshot) &&
        action.refusal.snapshot > 0 &&
        action.refusal.snapshot <= 100,
    );
    assert.ok(Number.isSafeInteger(action.refusal.index) && action.refusal.index >= 0);
  }
  if (action.entity) {
    assert.ok(
      action.tool === "browser_click" &&
        action.target?.at(-1)?.role === "link" &&
        ["{thread}", "{job}", "{candidacy}"].some((token) => action.entity?.includes(token)),
    );
    validateLogicalPath(action.entity);
  }
  inputs[action.tool].parse({
    ...action.args,
    ...(targeted ? { target: "record-target" } : {}),
  });
  if (action.tool === "browser_navigate") {
    const url = action.args.url;
    assert.ok(typeof url === "string" && url.startsWith("/") && !url.startsWith("//"));
    validateLogicalPath(url);
  }
}
export function uiPath(
  raw: string,
  origin: string,
  thread: string,
  job?: string,
  currentUrl = origin,
  candidacy?: string,
): string {
  const url = new URL(raw, currentUrl);
  assert.ok(url.origin === origin && !url.username && !url.password);
  assert.ok(
    !url.hash ||
      url.hash === "#main-content" ||
      (url.pathname === "/profile" && url.hash === "#section-work"),
  );
  assert.equal(decodeURIComponent(url.pathname), url.pathname);
  assert.equal(new Set(url.searchParams.keys()).size, url.searchParams.size);
  if (url.pathname === `/conversations/${thread}` && !url.search)
    return `/conversations/{thread}${url.hash}`;
  if (job && url.pathname === `/engagements/${job}` && !url.search)
    return `/engagements/{job}${url.hash}`;
  if (job && url.pathname === `/search/${job}`) {
    assert.equal(url.searchParams.size, 2);
    if (url.searchParams.get("from") === "eng" && url.searchParams.get("e") === job)
      return `/search/{job}?from=eng&e={job}${url.hash}`;
    assert.ok(
      candidacy &&
        url.searchParams.get("from") === "decide" &&
        url.searchParams.get("d") === `slot/${candidacy}`,
    );
    return `/search/{job}?from=decide&d=slot/{candidacy}${url.hash}`;
  }
  if (candidacy && url.pathname === `/decisions/slot/${candidacy}` && !url.search)
    return `/decisions/slot/{candidacy}${url.hash}`;
  assert.ok(
    [
      "/",
      "/decisions",
      "/engagements",
      "/search",
      "/profile",
      "/preferences",
      "/notifications",
      "/calendar",
      "/reports",
      "/conditions",
    ].includes(url.pathname),
  );
  const query: string[] = [];
  for (const [key, value] of url.searchParams) {
    assert.equal(url.pathname, "/decisions");
    if (key === "tab") assert.ok([...CANDIDATE_DECISION_KINDS, "log", "pending"].includes(value));
    else if (key === "page" || key === "logPage")
      assert.ok(
        Number.isSafeInteger(Number(value)) && Number(value) > 0 && String(Number(value)) === value,
      );
    else assert.ok(key === "panel" && candidacy && value === `slot:${candidacy}`);
  }
  for (const key of ["tab", "page", "logPage", "panel"]) {
    const value = url.searchParams.get(key);
    if (value !== null) query.push(`${key}=${key === "panel" ? "slot:{candidacy}" : value}`);
  }
  return url.pathname + (query.length ? `?${query.join("&")}` : "") + url.hash;
}
