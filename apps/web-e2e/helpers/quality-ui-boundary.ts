import {
  UI_MANIFEST,
  inputs,
  validateUiAction,
  uiPath,
  uiDocumentPath,
  bindUiPath,
  type UiTool,
  type UiPhase,
  type UiAction,
} from "../../backend/src/testing/quality-ui-contract.ts";
export {
  UI_MANIFEST,
  validateUiAction,
  uiPath,
  type UiTool,
  type UiPhase,
  type UiAction,
} from "../../backend/src/testing/quality-ui-contract.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { createConnection } from "@playwright/mcp";
import {
  Client,
  InMemoryTransport,
  isSpecType,
  type ListToolsResult,
} from "@modelcontextprotocol/client";
import type { Locator, Page } from "quality-playwright";
import { z } from "zod";
import { assertQualityRecordSafety } from "../../backend/src/testing/quality-record.ts";
import {
  readLocator,
  readScreen,
  readUpstreamText,
  resolveScreen,
  type ScreenNode,
  locateScreen,
  locatableScreen,
} from "./quality-ui-meaning.ts";

/** The rendered buttons whose id is an `interview_slots` row; the kind decides what a press means. */
const SLOT_TEST_IDS = {
  choose: "decision-slot-choose-",
  block: "availability-block-interview-",
} as const;
export type SlotTarget = { kind: keyof typeof SLOT_TEST_IDS; id: string };

export function assertUiManifest(list: ListToolsResult) {
  const shape = list.tools
    .map((t) => [t.name, t.inputSchema])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.equal(list.tools.length, 29);
  assert.equal(createHash("sha256").update(JSON.stringify(shape)).digest("hex"), UI_MANIFEST);
}
/** The only actor connection; all upstream results remain inside this owner. */
export async function openUiBoundary(
  page: Page,
  options: {
    origin: string;
    thread: string;
    job?: string;
    candidacy?: () => Promise<string | undefined>;
    output: string;
    secrets: readonly string[];
    beforeCall: (kind: "actor" | "locator") => void;
  },
) {
  const client = new Client({ name: "quality-ui", version: "1" });
  const server = await createConnection(
    {
      capabilities: ["testing"],
      outputDir: options.output,
      snapshot: { mode: "none" },
      saveSession: false,
      imageResponses: "omit",
      codegen: "none",
    },
    async () => page.context(),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    assertUiManifest(await client.listTools());
  } catch (error) {
    try {
      await client.close();
    } finally {
      await server.close();
    }
    throw error;
  }
  let screen: ScreenNode[] = [],
    generation = 0;
  let phase: UiPhase = "input";
  const tokens = new Map<string, ScreenNode>(),
    prefix = randomBytes(6).toString("hex");
  const issued = new Map<number, number>();
  const safe = (value: unknown) => assertQualityRecordSafety(value, options.secrets);
  let candidacy: string | undefined;
  const pathOf = (url: string) =>
    uiPath(url, options.origin, options.thread, options.job, page.url(), candidacy);
  const checkPage = async () => {
    phase = "page";
    assert.equal(page.context().pages().length, 1);
    candidacy = await options.candidacy?.();
    const path = pathOf(page.url());
    assert.equal(
      await page
        .locator('input[type="password"]:visible, input[autocomplete="one-time-code"]:visible')
        .count(),
      0,
    );
    const fields = await page.locator("input:visible,textarea:visible").evaluateAll((nodes) =>
      nodes.map((n) => ({
        name: n.getAttribute("name") ?? "",
        type: n.getAttribute("type") ?? "",
      })),
    );
    for (const field of fields)
      assert.doesNotMatch(field.name, /password|secret|token|cookie|credential|session/i);
    return path;
  };
  const call = async (tool: string, args: Record<string, unknown>, kind: "actor" | "locator") => {
    phase = kind === "locator" ? "locator" : "dispatch";
    options.beforeCall(kind);
    const result = await client.callTool({ name: tool, arguments: args });
    phase = "private_output";
    assert.deepEqual(
      await readdir(options.output),
      [],
      "upstream produced private diagnostic output",
    );
    phase = "result";
    safe(result);
    assert.notEqual(result.isError, true, "UI operation failed");
    return result;
  };
  /** The model's view hands a target only to a node `prepare` can locate; the rest stay readable. */
  const projection = (nodes: ScreenNode[], locatable?: Set<ScreenNode>): unknown[] =>
    nodes.flatMap((node) => {
      if (node.role === "generic" && !node.name && !node.text)
        return projection(node.children, locatable);
      const token = `${prefix}-${generation}-${tokens.size}`;
      const issue = locatable?.has(node);
      if (issue) tokens.set(token, node);
      return {
        role: node.role,
        name: node.name,
        text: node.text,
        ...(issue ? { target: token } : {}),
        children: projection(node.children, locatable),
      };
    });
  const slotTarget = async (action: UiAction): Promise<SlotTarget | undefined> => {
    if (action.tool !== "browser_click" || action.target?.at(-1)?.role !== "button")
      return undefined;
    let button: Page | Locator = page;
    for (const step of action.target) {
      button =
        step.by === "role"
          ? button.getByRole(step.role as Parameters<Page["getByRole"]>[0], {
              name: step.name,
              exact: step.exact,
            })
          : button.getByLabel(step.name, { exact: step.exact });
    }
    assert.ok("count" in button);
    assert.equal(await button.count(), 1);
    const testId = await button.getAttribute("data-testid");
    if (testId?.startsWith(SLOT_TEST_IDS.choose))
      return { kind: "choose", id: z.uuid().parse(testId.slice(SLOT_TEST_IDS.choose.length)) };
    // A calendar block names its time; only the slot id finds it again once a replay moves it.
    const block = z
      .uuid()
      .safeParse(
        testId?.startsWith(SLOT_TEST_IDS.block)
          ? testId.slice(SLOT_TEST_IDS.block.length)
          : undefined,
      );
    return block.success ? { kind: "block", id: block.data } : undefined;
  };
  return {
    phase: () => phase,
    evidence: async () => {
      const path = uiDocumentPath(await checkPage());
      const document = new URL(path, options.origin).pathname;
      assert.ok(
        ["/conversations/{thread}", "/decisions", "/decisions/slot/{candidacy}"].includes(
          decodeURIComponent(document),
        ),
      );
      const main = page.getByRole("main");
      assert.equal(await main.count(), 1);
      const inspect = async () => {
        await checkPage();
        safe(await main.innerText());
        const rendered = await main.evaluate((root) =>
          [root, ...root.querySelectorAll("*")].map((node) => ({
            attributes: ["placeholder", "title", "alt", "aria-label"].map((key) =>
              node.getAttribute(key),
            ),
            styles: [null, "::before", "::after", "::marker"].map((pseudo) => {
              const style = getComputedStyle(node, pseudo);
              return {
                content: style.content,
                resources: [...style]
                  .map((property) => style.getPropertyValue(property))
                  .filter((value) => value.includes("url(")),
              };
            }),
          })),
        );
        safe(rendered);
        assert.ok(rendered.every((node) => node.styles.every((style) => !style.resources.length)));
        safe(
          await main
            .locator("input,textarea")
            .evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value)),
        );
      };
      await inspect();
      const bytes = await main.screenshot({
        type: "png",
        animations: "disabled",
        caret: "hide",
        mask: [main.locator("img,svg,canvas,video,iframe")],
      });
      await inspect();
      assert.ok(bytes.length <= 512 * 1024);
      return { path, bytes };
    },
    slotTarget,
    tools: Object.entries(inputs).map(([name, schema]) => {
      const tool = {
        name,
        description:
          "Use your own visible UI. Successful actions return a fresh snapshot; use targets from the latest returned screen. Only an element that carries a target can be acted on. Refused actions require an explicit new snapshot." +
          (name === "browser_navigate" ? " The URL can be a path returned by a snapshot." : ""),
        inputSchema: z.toJSONSchema(schema),
      };
      if (!isSpecType.Tool(tool)) throw new Error("invalid UI tool");
      return tool;
    }),
    prepare: async (name: string, raw: unknown): Promise<UiAction> => {
      phase = "input";
      assert.ok(Object.hasOwn(inputs, name), "unsupported UI tool");
      const tool = name as UiTool,
        args = inputs[tool].parse(raw);
      safe(args);
      await checkPage();
      phase = "navigation";
      if ("url" in args)
        return {
          tool,
          args: {
            url: pathOf(bindUiPath(args.url, options.thread, options.job, candidacy)),
          },
        };
      if (!("target" in args)) return { tool, args };
      phase = "target_token";
      const node = tokens.get(args.target);
      if (!node) {
        const [owner, snapshotText, indexText, extra] = args.target.split("-");
        const snapshot = Number(snapshotText),
          index = Number(indexText);
        assert.ok(
          owner === prefix &&
            extra === undefined &&
            String(snapshot) === snapshotText &&
            String(index) === indexText,
        );
        assert.ok(
          Number.isSafeInteger(index) &&
            index >= 0 &&
            snapshot < generation &&
            index < (issued.get(snapshot) ?? 0),
        );
        return {
          tool,
          args: "text" in args ? { text: args.text } : {},
          refusal: { reason: "stale_target", snapshot, index },
        };
      }
      assert.ok(node?.ref, "stale or foreign UI target");
      phase = "target_navigation";
      if (node.href) pathOf(node.href);
      phase = "target_semantic";
      const semantic = locateScreen(screen, node);
      const candidate = semantic
        .map(
          (step) =>
            `getByRole(${JSON.stringify(step.role)}, {name:${JSON.stringify(step.name)},exact:true})`,
        )
        .join(".");
      const locator = readLocator(
        readUpstreamText(
          await call("browser_generate_locator", { target: candidate }, "locator"),
          "locator",
        ),
      );
      assert.equal(resolveScreen(screen, locator).ref, node.ref);
      const entity = node.href ? pathOf(node.href) : undefined;
      return {
        tool,
        args: "text" in args ? { text: args.text } : {},
        target: locator,
        ...(entity && ["{thread}", "{job}", "{candidacy}"].some((token) => entity.includes(token))
          ? { entity }
          : {}),
      };
    },
    execute: async (action: UiAction, slot?: SlotTarget) => {
      phase = "input";
      validateUiAction(action);
      await checkPage();
      safe(action);
      if (action.refusal) {
        phase = "target_token";
        assert.ok(
          action.refusal.snapshot < generation &&
            action.refusal.index < (issued.get(action.refusal.snapshot) ?? 0),
        );
        options.beforeCall("actor");
        tokens.clear();
        screen = [];
        generation++;
        return {
          model: {
            status: "refused",
            reason: "stale_target",
            executed: false,
            next: "Take a new snapshot and use a target from that snapshot.",
          },
          observation: {
            path: pathOf(page.url()),
            status: "refused",
            reason: "stale_target",
            executed: false,
          },
        };
      }
      const args = { ...action.args };
      phase = "target";
      if (action.target) {
        const normalizedUrl = (href: string) => {
          const url = new URL(href, page.url());
          url.searchParams.sort();
          return url.href;
        };
        const flatten = (nodes: ScreenNode[]): ScreenNode[] =>
          nodes.flatMap((node) => [node, ...flatten(node.children)]);
        const bound = action.entity
          ? bindUiPath(action.entity, options.thread, options.job, candidacy)
          : undefined;
        let slotName: string | undefined;
        if (slot) {
          const button = page.getByTestId(`${SLOT_TEST_IDS[slot.kind]}${z.uuid().parse(slot.id)}`);
          // The latest snapshot already holds the screen: a slot button absent or doubled stops here.
          assert.equal(await button.count(), 1);
          slotName = (await button.getAttribute("aria-label")) ?? (await button.innerText());
        }
        const last = action.target.length - 1;
        const target = action.target.map((step, index) =>
          slotName && index === last ? { ...step, name: slotName, exact: true } : step,
        );
        if (slot) assert.deepEqual(await slotTarget({ ...action, target }), slot);
        const matches = slotName
          ? [resolveScreen(screen, target)]
          : bound
            ? flatten(screen).filter(
                (node) =>
                  node.role === "link" &&
                  node.href &&
                  normalizedUrl(node.href) === normalizedUrl(bound),
              )
            : [resolveScreen(screen, action.target)];
        assert.equal(
          matches.length,
          1,
          `ambiguous or missing bound entity at ${pathOf(page.url())}`,
        );
        const node = matches[0];
        assert.ok(node);
        assert.ok(node.ref);
        if (node.href) pathOf(node.href);
        args.target = node.ref;
      }
      if (typeof args.url === "string") {
        phase = "navigation";
        const url = bindUiPath(args.url, options.thread, options.job, candidacy);
        pathOf(url);
        args.url = new URL(url, options.origin).href;
      }
      const result = await call(action.tool, args, "actor");
      tokens.clear();
      generation++;
      const path = await checkPage();
      if (action.tool !== "browser_snapshot") {
        screen = [];
        return {
          model: {
            status: "acknowledged",
            next: "Take a new snapshot before choosing another target.",
          },
          observation: { path, status: "acknowledged" },
        };
      }
      phase = "observation";
      screen = readScreen(readUpstreamText(result, "snapshot"));
      const observation = { path, screen: projection(screen) };
      safe(observation);
      const model = { path, screen: projection(screen, locatableScreen(screen)) };
      issued.set(generation, tokens.size);
      if (issued.size > 100) {
        const oldest = issued.keys().next().value;
        assert.ok(oldest !== undefined);
        issued.delete(oldest);
      }
      return { model, observation };
    },
    close: async () => {
      try {
        await client.close();
      } finally {
        await server.close();
      }
    },
  };
}
