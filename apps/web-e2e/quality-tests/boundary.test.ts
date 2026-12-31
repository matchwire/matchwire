import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "quality-playwright";
import { QualityBrowserOwner } from "../helpers/quality-browser-owner.ts";
import {
  openUiBoundary,
  uiPath,
  validateUiAction,
  type UiAction,
} from "../helpers/quality-ui-boundary.ts";

test("decision navigation binds the owned candidacy across queue, panel, detail and posting", () => {
  const origin = "http://example.invalid";
  for (const [path, logical] of [
    ["/conditions", "/conditions"],
    ["/decisions?tab=slot", "/decisions?tab=slot"],
    [
      "/decisions?tab=slot&page=2&panel=slot%3Aowned",
      "/decisions?tab=slot&page=2&panel=slot:{candidacy}",
    ],
    ["/decisions?tab=log&logPage=2", "/decisions?tab=log&logPage=2"],
    ["/decisions/slot/owned", "/decisions/slot/{candidacy}"],
    ["/search/job?from=decide&d=slot%2Fowned", "/search/{job}?from=decide&d=slot/{candidacy}"],
  ] as const) {
    assert.equal(uiPath(path, origin, "thread", "job", origin, "owned"), logical);
    validateUiAction({ tool: "browser_navigate", args: { url: logical } });
    if (logical.includes("{candidacy}"))
      validateUiAction({
        tool: "browser_click",
        args: {},
        target: [{ by: "role", role: "link", name: "See details", exact: true }],
        entity: logical,
      });
  }
  for (const path of [
    "/decisions?panel=slot:foreign",
    "/decisions/slot/foreign",
    "/decisions?panel=slot:owned&panel=slot:owned",
    "/decisions?tab=slot&token=x",
    "/decisions?tab=unknown",
    "/decisions?page=0",
    "/decisions?page=1e2",
    "/decisions?panel=proposal:owned",
    "/search/foreign?from=decide&d=slot/owned",
    "/search/job?from=decide&d=slot/foreign",
    "/search/job?from=decide&d=slot/owned&x=1",
  ])
    assert.throws(() => uiPath(path, origin, "thread", "job", origin, "owned"));
});

test("candidate navigation keeps finite fragments and resolves in-page links on the current document", () => {
  const origin = "http://example.invalid";
  for (const path of [
    "/calendar",
    "/reports",
    "/profile#section-work",
    "/engagements/own#main-content",
  ]) {
    const logical = uiPath(path, origin, "thread", "own");
    validateUiAction({ tool: "browser_navigate", args: { url: logical } });
  }
  assert.equal(
    uiPath("#main-content", origin, "thread", "own", `${origin}/engagements/own`),
    "/engagements/{job}#main-content",
  );
  for (const path of [
    "/reports?token=secret",
    "/calendar?x=1",
    "/profile#unknown",
    "/calendar#section-work",
    "/engagements/foreign#main-content",
    "https://foreign.invalid/#main-content",
    "/api/auth/get-session#main-content",
  ])
    assert.throws(() => uiPath(path, origin, "thread", "own"));
});

test("visible candidate links prepare, execute and replay with the real public boundary", async () => {
  const app = createServer((_request, response) =>
    response
      .setHeader("Content-Type", "text/html")
      .end(
        '<main id="main-content"><a href="#main-content">Skip to content</a><a href="/calendar">Calendar</a><a href="/reports">Reports</a><a href="/profile#section-work">Add to your profile</a><section id="section-work">Work</section></main>',
      ),
  );
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const output = await mkdtemp(join(tmpdir(), "mw-ui-navigation-"));
  const owner = new QualityBrowserOwner({
    deadline: Date.now() + 60000,
    signal: new AbortController().signal,
    locale: "en-US",
    timezoneId: "Asia/Tokyo",
  });
  let boundary: Awaited<ReturnType<typeof openUiBoundary>> | undefined;
  try {
    const lane = await owner.startBrowserWith<Page>(origin, (options) => chromium.launch(options));
    const page = await lane.page();
    await page.goto(`${origin}/engagements/own`);
    boundary = await openUiBoundary(page, {
      origin,
      thread: "thread",
      job: "own",
      output,
      secrets: [],
      beforeCall: () => {},
    });
    for (const [name, path] of [
      ["Skip to content", "/engagements/own#main-content"],
      ["Calendar", "/calendar"],
      ["Reports", "/reports"],
      ["Add to your profile", "/profile#section-work"],
    ]) {
      const view = JSON.parse(
        JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
      );
      const target = view.screen[0].children.find(
        (node: { name: string }) => node.name === name,
      ).target;
      const action = await boundary.prepare("browser_click", { target });
      await boundary.execute(action);
      assert.equal(page.url(), `${origin}${path}`);
      await boundary.execute({ tool: "browser_snapshot", args: {} });
      await boundary.execute(action);
      assert.equal(page.url(), `${origin}${path}`);
    }
  } finally {
    await boundary?.close();
    assert.equal(await owner.close(), true);
    app.closeAllConnections();
    await new Promise<void>((done) => app.close(() => done()));
    await rm(output, { recursive: true, force: true });
  }
});

test("posting links bind only the owned engagement and reject extra or foreign query inputs", () => {
  const origin = "http://example.invalid",
    path = "/search/{job}?from=eng&e={job}";
  assert.equal(uiPath("/search/own?e=own&from=eng", origin, "thread", "own"), path);
  validateUiAction({ tool: "browser_navigate", args: { url: path } });
  for (const raw of [
    "/search/other?from=eng&e=other",
    "/search/own",
    "/search/own?from=eng&e=other",
    "/search/own?from=other&e=own",
    "/search/own?from=eng&e=own&e=own",
    "/search/own?from=eng&e=own&x=1",
    "https://example.invalid/search/own?from=eng&e=own",
  ])
    assert.throws(() => uiPath(raw, origin, "thread", "own"));
});

test("actor input is refused before upstream execution; snapshots bind targets to one generation", async () => {
  const app = createServer((_request, response) =>
    response.end(
      '<body><input aria-label="Reply"><button>Send reply</button><a href="/search/owned-job?e=owned-job&from=eng">Posting</a><nav aria-label="Global navigation"><a href="/">Home</a><button data-testid="decision-slot-choose-11111111-1111-4111-8111-111111111111">Choose slot</button></nav><nav aria-label="Section navigation"><a href="/profile">Home</a><button data-testid="decision-slot-choose-22222222-2222-4222-8222-222222222222">Choose slot</button></nav><main><a href="/">Home</a><button>Same</button><button>Same</button><a href="/org">Foreign</a></main></body>',
    ),
  );
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`,
    output = await mkdtemp(join(tmpdir(), "mw-ui-boundary-"));
  const owner = new QualityBrowserOwner({
    deadline: Date.now() + 60_000,
    signal: new AbortController().signal,
    locale: "en-US",
    timezoneId: "Asia/Tokyo",
  });
  let boundary: Awaited<ReturnType<typeof openUiBoundary>> | undefined,
    calls = 0;
  try {
    const lane = await owner.startBrowserWith<Page>(origin, (options) => chromium.launch(options));
    const page = await lane.page();
    await page.goto(origin);
    boundary = await openUiBoundary(page, {
      origin,
      thread: "owned-thread",
      job: "owned-job",
      output,
      secrets: ["synthetic-secret"],
      beforeCall: () => {
        calls++;
      },
    });
    const view = JSON.parse(
      JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
    );
    const token = view.screen.find((row: { role: string }) => row.role === "textbox").target;
    const before = calls;
    for (const [tool, args] of [
      ["browser_evaluate", { function: "() => 1" }],
      ["browser_run_code_unsafe", { code: "x" }],
      ["browser_snapshot", { filename: "output.yml" }],
      ["browser_snapshot", { target: token }],
      ["browser_type", { target: token, text: "synthetic-secret" }],
      ["browser_type", { target: token, text: "bearer example-secret-value" }],
      ["browser_click", { target: "getByRole('button')" }],
      ["browser_click", { target: "foreign-1" }],
      ["browser_type", { target: token, text: "normal", submit: true }],
      ["browser_press_key", { key: "Meta+R" }],
      ["browser_wait_for", { time: 3 }],
      ["browser_wait_for", { text: "unbounded" }],
    ] as const)
      await assert.rejects(boundary.prepare(tool, args));
    for (const url of [
      "file:///tmp/secret",
      "data:text/html,secret",
      "javascript:alert(1)",
      "http://127.0.0.1:1/",
      `${origin}/api/auth/get-session`,
      `${origin}/signin`,
      `${origin}/org`,
      origin.replace("http://", "http://user:pass@"),
    ])
      await assert.rejects(boundary.prepare("browser_navigate", { url }));
    assert.equal(calls, before);
    await assert.rejects(boundary.prepare("browser_navigate", { url: "/org" }));
    assert.equal(boundary.phase(), "navigation");
    await assert.rejects(boundary.prepare("browser_snapshot", { filename: "private" }));
    assert.equal(boundary.phase(), "input");
    await assert.rejects(boundary.prepare("browser_click", { target: "foreign" }));
    assert.equal(boundary.phase(), "target_token");
    const action = await boundary.prepare("browser_type", {
      target: token,
      text: "Two office days, please.",
    });
    await boundary.execute(action);
    assert.equal(await page.getByRole("textbox").inputValue(), "Two office days, please.");
    assert.equal(
      (await boundary.prepare("browser_click", { target: token })).refusal?.reason,
      "stale_target",
    );
    await page.getByRole("textbox").evaluate((node) => node.setAttribute("type", "password"));
    const count = calls;
    await assert.rejects(boundary.prepare("browser_snapshot", {}));
    assert.equal(boundary.phase(), "page");
    assert.equal(calls, count);
    await page.locator("input").evaluate((node) => node.setAttribute("type", "text"));
    const fresh = JSON.parse(
      JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
    );
    const posting = await boundary.prepare("browser_click", {
      target: fresh.screen.find((row: { role: string }) => row.role === "link").target,
    });
    assert.equal(posting.entity, "/search/{job}?from=eng&e={job}");
    await boundary.execute(posting);
    assert.equal(page.url(), `${origin}/search/owned-job?e=owned-job&from=eng`);
    for (const [scope, path] of [
      ["Global navigation", "/"],
      ["Section navigation", "/profile"],
    ]) {
      let snapshot = JSON.parse(
        JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
      );
      let navigation = snapshot.screen.find((row: { name: string }) => row.name === scope);
      const slot = await boundary.prepare("browser_click", {
        target: navigation.children[1].target,
      });
      assert.deepEqual(await boundary.slotTarget(slot), {
        kind: "choose",
        id:
          scope === "Global navigation"
            ? "11111111-1111-4111-8111-111111111111"
            : "22222222-2222-4222-8222-222222222222",
      });
      await boundary.execute(slot);
      await page.getByRole("button", { name: "Choose slot", exact: true }).evaluateAll((nodes) => {
        for (const node of nodes) node.textContent = "Choose rescheduled slot";
      });
      await boundary.execute({ tool: "browser_snapshot", args: {} });
      if (scope === "Global navigation") {
        const chosen = { kind: "choose" as const, id: "11111111-1111-4111-8111-111111111111" };
        await boundary.execute(slot, chosen);
        await page
          .getByRole("button", { name: "Choose rescheduled slot", exact: true })
          .evaluateAll((nodes) => {
            const first = nodes[0]!.getAttribute("data-testid")!;
            nodes[0]!.setAttribute("data-testid", nodes[1]!.getAttribute("data-testid")!);
            nodes[1]!.setAttribute("data-testid", first);
          });
        await boundary.execute({ tool: "browser_snapshot", args: {} });
        const beforeWrongIdentity = calls;
        await assert.rejects(boundary.execute(slot, chosen));
        assert.equal(
          calls,
          beforeWrongIdentity,
          "a different slot must be refused before dispatch",
        );
      }
      snapshot = JSON.parse(
        JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
      );
      navigation = snapshot.screen.find((row: { name: string }) => row.name === scope);
      const home = await boundary.prepare("browser_click", {
        target: navigation.children[0].target,
      });
      assert.equal(home.target?.length, 2);
      await boundary.execute(home);
      assert.equal(page.url(), `${origin}${path}`);
      await boundary.execute({ tool: "browser_snapshot", args: {} });
      await boundary.execute(home);
      assert.equal(page.url(), `${origin}${path}`, "semantic chain replays on a fresh snapshot");
    }
    {
      // A calendar block is found by its slot's id, whatever time its name says on replay.
      const id = "33333333-3333-4333-8333-333333333333";
      await page.evaluate((testId) => {
        const block = document.createElement("button");
        block.dataset.testid = testId;
        block.setAttribute("aria-label", "Interview (proposed) 12/3(Thu)10:00–11:00");
        block.textContent = "10:00";
        document.body.append(block);
      }, `availability-block-interview-${id}`);
      const view = JSON.parse(
        JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
      );
      const block = await boundary.prepare("browser_click", {
        target: view.screen.find((row: { name: string }) => row.name.startsWith("Interview"))
          .target,
      });
      assert.deepEqual(await boundary.slotTarget(block), { kind: "block", id });
      const located = page.getByTestId(`availability-block-interview-${id}`);
      await located.evaluate((node) =>
        node.setAttribute("aria-label", "Interview (proposed) 12/3(Thu)10:03–11:03"),
      );
      await boundary.execute({ tool: "browser_snapshot", args: {} });
      await assert.rejects(boundary.execute(block), "the recorded name no longer resolves");
      await boundary.execute({ tool: "browser_snapshot", args: {} });
      const beforeBlock = calls;
      await boundary.execute(block, { kind: "block", id });
      assert.equal(calls, beforeBlock + 1);
      await located.evaluate((node) => node.setAttribute("data-testid", "moved"));
      await boundary.execute({ tool: "browser_snapshot", args: {} });
      const beforeMissing = calls;
      await assert.rejects(boundary.execute(block, { kind: "block", id }));
      assert.equal(calls, beforeMissing, "a block not on the screen is refused before dispatch");
      await page.getByTestId("moved").evaluate((node) => node.remove());
    }
    const snapshot = JSON.parse(
      JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
    );
    const main = snapshot.screen.find((row: { role: string }) => row.role === "main");
    const beforeRefusal = calls;
    // Two buttons no semantic chain tells apart are shown, and neither is handed a target.
    const same = main.children.filter((row: { name: string }) => row.name === "Same");
    assert.deepEqual(
      same.map((row: { role: string; target?: string }) => [row.role, row.target]),
      [
        ["button", undefined],
        ["button", undefined],
      ],
    );
    const foreign = main.children.find((row: { name: string }) => row.name === "Foreign").target;
    assert.equal(typeof foreign, "string");
    await assert.rejects(boundary.prepare("browser_click", { target: foreign }));
    assert.equal(boundary.phase(), "target_navigation");
    assert.equal(calls, beforeRefusal);
  } finally {
    await boundary?.close();
    assert.equal(await owner.close(), true);
    app.closeAllConnections();
    await new Promise<void>((done) => app.close(() => done()));
    await rm(output, { recursive: true, force: true });
  }
});

test("a snapshot hands a target only to an element the boundary can locate", async () => {
  const app = createServer((_request, response) =>
    response
      .setHeader("Content-Type", "text/html")
      .end(
        '<main><h1>Exchange</h1><a href="/calendar">Calendar</a><p>First synthetic line</p><p>Second synthetic line</p><ul><li>First row</li><li>Second row</li></ul></main>',
      ),
  );
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const output = await mkdtemp(join(tmpdir(), "mw-ui-locatable-"));
  const owner = new QualityBrowserOwner({
    deadline: Date.now() + 60000,
    signal: new AbortController().signal,
    locale: "en-US",
    timezoneId: "Asia/Tokyo",
  });
  let boundary: Awaited<ReturnType<typeof openUiBoundary>> | undefined;
  const calls = { actor: 0, locator: 0 };
  try {
    const lane = await owner.startBrowserWith<Page>(origin, (options) => chromium.launch(options));
    const page = await lane.page();
    await page.goto(`${origin}/engagements/own`);
    boundary = await openUiBoundary(page, {
      origin,
      thread: "thread",
      job: "own",
      output,
      secrets: [],
      beforeCall: (kind) => {
        calls[kind]++;
      },
    });
    type Row = { role: string; name: string; target?: string; children: Row[] };
    const flatten = (rows: Row[]): Row[] => rows.flatMap((row) => [row, ...flatten(row.children)]);
    const view: { screen: Row[] } = JSON.parse(
      JSON.stringify((await boundary.execute({ tool: "browser_snapshot", args: {} })).model),
    );
    const rows = flatten(view.screen);
    const targets = (role: string) =>
      rows.filter((row) => row.role === role).map((row) => typeof row.target);
    assert.deepEqual(targets("paragraph"), ["undefined", "undefined"]);
    assert.deepEqual(targets("listitem"), ["undefined", "undefined"]);
    assert.deepEqual(targets("heading"), ["string"]);
    assert.deepEqual(targets("link"), ["string"]);
    const link = rows.find((row) => row.role === "link")?.target;
    assert.ok(link);
    const action = await boundary.prepare("browser_click", { target: link });
    assert.equal(calls.locator, 1);
    await boundary.execute(action);
    assert.equal(page.url(), `${origin}/calendar`);
    // The generation's count is the targets handed out: its last one is stale, the next was never issued.
    const issued = rows.filter((row) => row.target).length;
    const [prefix, generation] = link.split("-");
    assert.deepEqual(
      rows.flatMap((row) => (row.target ? [row.target] : [])),
      Array.from({ length: issued }, (_, index) => `${prefix}-${generation}-${index}`),
    );
    assert.equal(
      (
        await boundary.prepare("browser_click", {
          target: `${prefix}-${generation}-${issued - 1}`,
        })
      ).refusal?.reason,
      "stale_target",
    );
    await assert.rejects(
      boundary.prepare("browser_click", {
        target: `${prefix}-${generation}-${issued}`,
      }),
    );
    assert.equal(boundary.phase(), "target_token");
    assert.equal(calls.locator, 1);
  } finally {
    await boundary?.close();
    assert.equal(await owner.close(), true);
    app.closeAllConnections();
    await new Promise<void>((done) => app.close(() => done()));
    await rm(output, { recursive: true, force: true });
  }
});

test("evidence admits only inspected owned product content and rejects auth and secret inputs", async (t) => {
  const app = createServer((_request, response) =>
    response
      .setHeader("Content-Type", "text/html")
      .end('<main><p>Synthetic interview response</p><input aria-label="Reply"><svg></svg></main>'),
  );
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const output = await mkdtemp(join(tmpdir(), "mw-ui-evidence-"));
  const owner = new QualityBrowserOwner({
    deadline: Date.now() + 60000,
    signal: new AbortController().signal,
    locale: "en-US",
    timezoneId: "Asia/Tokyo",
  });
  let boundary: Awaited<ReturnType<typeof openUiBoundary>> | undefined;
  try {
    const lane = await owner.startBrowserWith<Page>(origin, (options) => chromium.launch(options));
    const page = await lane.page();
    await page.goto(`${origin}/decisions`);
    boundary = await openUiBoundary(page, {
      origin,
      thread: "owned-thread",
      output,
      secrets: ["synthetic-secret"],
      beforeCall: () => {},
    });
    const image = await boundary.evidence();
    assert.equal(image.path, "/decisions");
    assert.ok(image.bytes.length > 0 && image.bytes.length <= 512 * 1024);
    assert.equal(image.bytes.subarray(1, 4).toString(), "PNG");
    for (const path of ["/decisions", "/conversations/owned-thread"]) {
      await page.goto(`${origin}${path}#main-content`);
      assert.equal((await boundary.evidence()).path, path.replace("owned-thread", "{thread}"));
    }
    const getByRole = page.getByRole.bind(page);
    const oversized = t.mock.method(
      page,
      "getByRole",
      (...[role, options]: Parameters<typeof getByRole>) => {
        const locator = getByRole(role, options);
        if (role === "main")
          t.mock.method(locator, "screenshot", async () => Buffer.alloc(512 * 1024 + 1));
        return locator;
      },
    );
    try {
      await assert.rejects(boundary.evidence());
    } finally {
      oversized.mock.restore();
    }
    await page
      .getByRole("textbox")
      .evaluate((node) => node.setAttribute("placeholder", "synthetic-secret"));
    await assert.rejects(boundary.evidence());
    await page.getByRole("textbox").evaluate((node) => node.removeAttribute("placeholder"));
    await page.addStyleTag({ content: 'main p::before {content: "synthetic-secret"}' });
    await assert.rejects(boundary.evidence());
    await page.locator("style").evaluateAll((nodes) =>
      nodes.forEach((node) => {
        node.remove();
      }),
    );
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text y="20">synthetic-secret</text></svg>',
    ).toString("base64");
    for (const selector of ["main p", "main p::before", "main p::after"]) {
      const style = await page.addStyleTag({
        content: `${selector} { content: ""; background-image: url("data:image/svg+xml;base64,${svg}"); }`,
      });
      await assert.rejects(boundary.evidence(), selector);
      await style.evaluate((node) => node.parentNode?.removeChild(node));
    }
    await page.getByRole("textbox").fill("synthetic-secret");
    await assert.rejects(boundary.evidence());
    await page.getByRole("textbox").fill("ordinary synthetic reply");
    await page.getByRole("textbox").evaluate((node) => node.setAttribute("type", "password"));
    await assert.rejects(boundary.evidence());
    await page.goto(`${origin}/signin`);
    await assert.rejects(boundary.evidence());
    await page.goto(`${origin}/profile`);
    await assert.rejects(boundary.evidence());
  } finally {
    await boundary?.close();
    assert.equal(await owner.close(), true);
    app.closeAllConnections();
    await new Promise<void>((done) => app.close(() => done()));
    await rm(output, { recursive: true, force: true });
  }
});

test("every returned location can be used for navigation and replayed with fresh owned identities", async () => {
  const paths = [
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
    "/conversations/{thread}",
    "/engagements/{job}",
    "/search/{job}?from=eng&e={job}",
    "/search/{job}?from=decide&d=slot/{candidacy}",
    "/decisions/slot/{candidacy}",
    "/decisions?tab=slot&page=2&panel=slot:{candidacy}",
    "/decisions?tab=log&logPage=2",
  ];
  const locations = [
    ...paths,
    ...paths.map((path) => `${path}#main-content`),
    "/profile#section-work",
  ];
  const app = createServer((_request, response) =>
    response
      .setHeader("Content-Type", "text/html")
      .end(
        '<main id="main-content"><h1>Owned page</h1><section id="section-work">Work</section></main>',
      ),
  );
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const output = await mkdtemp(join(tmpdir(), "mw-ui-location-"));
  const originals: UiAction[] = [];
  try {
    for (const world of ["first", "fresh"] as const) {
      const ids = {
        thread: `${world}-thread`,
        job: `${world}-job`,
        candidacy: `${world}-candidacy`,
      };
      const owner = new QualityBrowserOwner({
        deadline: Date.now() + 90000,
        signal: new AbortController().signal,
        locale: "en-US",
        timezoneId: "Asia/Tokyo",
      });
      let boundary: Awaited<ReturnType<typeof openUiBoundary>> | undefined;
      let calls = 0;
      try {
        const lane = await owner.startBrowserWith<Page>(origin, (options) =>
          chromium.launch(options),
        );
        const page = await lane.page();
        await page.goto(origin);
        boundary = await openUiBoundary(page, {
          origin,
          ...ids,
          candidacy: async () => ids.candidacy,
          output,
          secrets: [],
          beforeCall: () => {
            calls++;
          },
        });
        for (const [index, logical] of locations.entries()) {
          const actual = logical
            .replaceAll("{thread}", ids.thread)
            .replaceAll("{job}", ids.job)
            .replaceAll("{candidacy}", ids.candidacy);
          const action: UiAction | undefined =
            world === "first"
              ? await boundary.prepare("browser_navigate", { url: new URL(actual, origin).href })
              : originals[index];
          assert.ok(action);
          if (world === "first") originals.push(action);
          const acknowledged = await boundary.execute(action);
          assert.equal(acknowledged.observation.path, logical);
          const snapshot = await boundary.execute({ tool: "browser_snapshot", args: {} });
          assert.ok("path" in snapshot.model);
          assert.equal(snapshot.model.path, logical);
          const returned = await boundary.prepare("browser_navigate", { url: snapshot.model.path });
          assert.deepEqual(returned, action);
          await boundary.execute(returned);
          assert.equal(page.url(), new URL(actual, origin).href);
        }
        const before = calls;
        for (const url of [
          "https://foreign.invalid/engagements/{job}",
          "//foreign.invalid/{job}",
          "/engagements/{unknown}",
          "/engagements/{thread}",
          "/engagements/foreign",
          "/engagements/%7Bjob%7D",
          "/conversations/{thread}?token=x",
          "/decisions?panel=slot:{candidacy}&panel=slot:{candidacy}",
          "/decisions?panel=slot:foreign",
          "/search/{job}?from=decide&d=slot:foreign",
          "/api/auth/{thread}",
        ])
          await assert.rejects(boundary.prepare("browser_navigate", { url }));
        assert.equal(calls, before);
      } finally {
        await boundary?.close();
        assert.equal(await owner.close(), true);
      }
    }
  } finally {
    app.closeAllConnections();
    await new Promise<void>((done) => app.close(() => done()));
    await rm(output, { recursive: true, force: true });
  }
});
