import { LOOPBACK_SERVER_ARGS, listeningOrigin, spawnTestServer } from "./test-server.mts";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, devices } from "playwright-core";

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(DOCS_ROOT, "server.mts");
const CHROME =
  process.env.MW_CHROME_PATH ??
  (existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : chromium.executablePath());
let server;
let owned;
let browser;
let serverOutput = "";

async function waitUntilReady(child, url, output) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(output());
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // The server already listens, so no throw is expected; one that lasts ends at the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Next.js did not become ready\n${output()}`);
}

// The language switch is a server-rendered button whose opening lives only in
// a React handler. A key or click that lands before the root has hydrated is
// dropped and the switch stays closed however long the wait is, so every
// operation on it first waits for the page to say it hydrated.
// Network idle says only that the requests stopped.
const HYDRATED = 'html[data-hydrated="true"]';
// How long the delayed switch keeps holding the page's scripts back once it
// has seen the page drawn and not hydrated. A press without the gate lands
// inside this window unless the runner stalls for all of it.
const SCRIPT_DELAY_MS = 3_000;

async function switchState(page, triggerName, localeName) {
  const read = async (reading) => {
    try {
      return JSON.stringify(await reading());
    } catch {
      return "unreadable";
    }
  };
  const trigger = page.getByRole("button", { name: triggerName }).filter({ visible: true }).first();
  const attribute = (name) => () => trigger.getAttribute(name, { timeout: 1_000 });
  return [
    `data-hydrated=${await read(() => page.locator("html").getAttribute("data-hydrated", { timeout: 1_000 }))}`,
    `trigger ${JSON.stringify(triggerName)} aria-expanded=${await read(attribute("aria-expanded"))}`,
    `data-state=${await read(attribute("data-state"))}`,
    `visible ${JSON.stringify(localeName)} options=${await read(() => page.getByText(localeName, { exact: true }).filter({ visible: true }).count())}`,
    `pathname=${await read(() => new URL(page.url()).pathname)}`,
  ].join(", ");
}

// One step of a switch. A red names the step it stopped at and what the page
// looked like there, so the log alone tells a page that never hydrated from a
// switch that never opened from a choice that never navigated.
async function step(page, name, triggerName, localeName, action) {
  try {
    return await action();
  } catch (error) {
    const state = await switchState(page, triggerName, localeName);
    throw new Error(`language switch stopped at the ${name} (${state}): ${error.message}`, {
      cause: error,
    });
  }
}

function waitHydrated(page, triggerName, localeName) {
  return step(page, "hydration wait", triggerName, localeName, () =>
    page.locator(HYDRATED).waitFor({ state: "attached" }),
  );
}

async function chooseLocale(page, triggerName, localeName, expectedPath) {
  await waitHydrated(page, triggerName, localeName);
  const option = page.getByText(localeName, { exact: true }).filter({ visible: true }).first();
  await step(page, "option wait", triggerName, localeName, async () => {
    const trigger = page
      .getByRole("button", { name: triggerName })
      .filter({ visible: true })
      .first();
    await trigger.focus();
    await trigger.press("Enter");
    await option.waitFor();
  });
  await step(page, "navigation wait", triggerName, localeName, async () => {
    await option.focus();
    await option.press("Enter");
    await page.waitForURL((url) => url.pathname === expectedPath);
  });
}

async function chooseMobileLocale(page, sidebarName, triggerName, localeName, expectedPath) {
  await waitHydrated(page, triggerName, localeName);
  const option = page.getByText(localeName, { exact: true }).filter({ visible: true }).first();
  await step(page, "option wait", triggerName, localeName, async () => {
    await page.getByRole("button", { name: sidebarName }).filter({ visible: true }).first().click();
    await page.getByRole("button", { name: triggerName }).filter({ visible: true }).first().click();
    await option.waitFor();
  });
  await step(page, "navigation wait", triggerName, localeName, async () => {
    await option.click();
    await page.waitForURL((url) => url.pathname === expectedPath);
  });
}

function assertNoVisibleMarkdownDelimiters(text, page) {
  const index = text.indexOf("**");
  assert.equal(
    index,
    -1,
    `${page}: visible Markdown delimiter near ${JSON.stringify(text.slice(Math.max(0, index - 40), index + 42))}`,
  );
}

try {
  owned = spawnTestServer(
    process.execPath,
    ["--experimental-strip-types", SERVER_ENTRY, ...LOOPBACK_SERVER_ARGS],
    {
      cwd: DOCS_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
    },
  );
  server = owned.child;
  await owned.spawned;
  server.stdout.on("data", (chunk) => {
    serverOutput += chunk;
  });
  server.stderr.on("data", (chunk) => {
    serverOutput += chunk;
  });
  const baseUrl = await listeningOrigin(server, () => serverOutput);
  await waitUntilReady(server, `${baseUrl}/docs/mcp`, () => serverOutput);

  // The signal is the client's alone: the server's HTML never carries it.
  assert.equal(
    (await (await fetch(`${baseUrl}/docs/faq`)).text()).includes("data-hydrated"),
    false,
  );

  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  // The switch pressed before hydration, built on purpose on every run. The
  // page's scripts are held until this check lets them go, so the page is
  // drawn and provably not hydrated when the switch is reached; they are let
  // go only a while after that, so a press that does not wait is dropped.
  const delayed = await browser.newPage();
  let releaseScripts;
  const scriptsReleased = new Promise((resolve) => {
    releaseScripts = resolve;
  });
  await delayed.route(
    (url) => url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js"),
    async (route) => {
      await scriptsReleased;
      // A page that closed while its scripts were held has nothing to resume.
      await route.continue().catch(() => {});
    },
  );
  await delayed.goto(`${baseUrl}/docs/faq`, { waitUntil: "domcontentloaded" });
  assert.equal(await delayed.locator("html").getAttribute("data-hydrated"), null);
  const release = setTimeout(releaseScripts, SCRIPT_DELAY_MS);
  try {
    await chooseLocale(delayed, "Choose a language", "日本語", "/ja/docs/faq");
  } finally {
    clearTimeout(release);
    releaseScripts();
  }
  assert.equal(await delayed.locator("html").getAttribute("lang"), "ja");
  assert.equal(await delayed.locator("html").getAttribute("data-hydrated"), "true");
  await delayed.unrouteAll({ behavior: "ignoreErrors" });
  await delayed.close();

  const desktop = await browser.newPage();
  // Check the served guide text. A ticket in MDX reaches readers without
  // passing through either the tool registry or the UI message catalogs.
  for (const locale of ["en", "ja", "zh-Hans", "zh-Hant"]) {
    const guides = readdirSync(join(DOCS_ROOT, "content/docs", locale), { recursive: true }).filter(
      (file) => file.endsWith(".mdx"),
    );
    assert.ok(guides.includes("person-webhooks.mdx"), locale);
    for (const guide of guides) {
      const parts = guide.replaceAll("\\", "/").slice(0, -4).split("/");
      if (parts.at(-1) === "index") parts.pop();
      const route = [locale === "en" ? "" : `/${locale}`, "docs", ...parts].join("/");
      const response = await desktop.goto(baseUrl + route);
      assert.equal(response?.status(), 200, route);
      assert.equal(new URL(desktop.url()).pathname, route);
      const article = await desktop.locator("article").innerText();
      assert.ok(article.trim(), route);
      assert.doesNotMatch(article, /\bMW-\d+\b/u, route);
    }
  }
  for (const locale of ["ja", "zh-Hans", "zh-Hant"]) {
    const response = await desktop.goto(`${baseUrl}/${locale}/docs`);
    assert.equal(response.status(), 200);
    assert.equal(new URL(desktop.url()).pathname, `/${locale}/docs`);
    await desktop.locator("article h1").waitFor();
  }
  await desktop.goto(`${baseUrl}/docs/mcp?source=product`);
  await desktop.waitForLoadState("networkidle");
  await chooseLocale(desktop, "Choose a language", "日本語", "/ja/docs/mcp");
  assert.equal(await desktop.locator("html").getAttribute("lang"), "ja");
  assert.equal(new URL(desktop.url()).search, "?source=product");
  await desktop.getByRole("heading", { name: "MCPツール", exact: true }).waitFor();

  const japaneseTrigger = desktop
    .getByRole("button", { name: "言語を選択" })
    .filter({ visible: true })
    .first();
  await waitHydrated(desktop, "言語を選択", "English");
  await japaneseTrigger.focus();
  await japaneseTrigger.press("Enter");
  await desktop.getByText("English", { exact: true }).filter({ visible: true }).first().waitFor();
  assert.equal(await desktop.getByText("简体中文", { exact: true }).count(), 1);
  assert.equal(await desktop.getByText("繁體中文", { exact: true }).count(), 1);
  await desktop.keyboard.press("Escape");
  // Focus comes back to the trigger itself. Fumadocs names the trigger with a
  // visually hidden text child rather than an aria-label, so the wait compares
  // the element, not an attribute.
  await desktop.waitForFunction(
    (trigger) => trigger === document.activeElement,
    await japaneseTrigger.elementHandle(),
  );
  assert.equal(
    await japaneseTrigger.evaluate((element) => element === document.activeElement),
    true,
  );
  await chooseLocale(desktop, "言語を選択", "English", "/docs/mcp");
  assert.equal(await desktop.locator("html").getAttribute("lang"), "en");
  await desktop.getByRole("heading", { name: "MCP tools", exact: true }).waitFor();

  await desktop.goto(`${baseUrl}/docs/connect/codex?source=product#codex`);
  await desktop.waitForLoadState("networkidle");
  assert.equal(new URL(desktop.url()).pathname, "/docs/connect/codex");
  assert.equal(await desktop.locator("html").getAttribute("lang"), "en");
  await desktop.getByRole("heading", { name: "Connect ChatGPT and Codex", exact: true }).waitFor();

  const nativePages = [
    {
      slug: "connect/patrol",
      en: "Daily patrol",
      ja: "毎日の巡回",
      zhHans: "每日巡查",
      zhHant: "每日巡查",
      zhHantBody: "每天早晨一次正合適",
    },
    {
      slug: "faq",
      en: "How matchwire works: FAQ",
      ja: "仕組みのFAQ",
      zhHans: "matchwire的工作方式：常见问题",
      zhHant: "matchwire如何運作：常見問題",
      zhHantBody: "公司不能搜尋候選人",
    },
    {
      slug: "getting-started",
      en: "Getting started",
      ja: "はじめての利用",
      zhHans: "首次使用",
      zhHant: "首次使用",
      zhHantBody: "每一步都只在畫面上完成",
    },
    {
      slug: "connect",
      en: "Connection manual",
      ja: "接続マニュアル",
      zhHans: "连接手册",
      zhHant: "連線手冊",
      zhHantBody: "您可以選擇連線平常使用的AI",
    },
    {
      slug: "connect/claude",
      en: "Connect Claude",
      ja: "Claudeをつなぐ",
      zhHans: "连接Claude",
      zhHant: "連線Claude",
      zhHantBody: "第一次進行瀏覽器授權",
    },
    {
      slug: "connect/codex",
      en: "Connect ChatGPT and Codex",
      ja: "ChatGPT・Codexをつなぐ",
      zhHans: "连接ChatGPT和Codex",
      zhHant: "連線ChatGPT與Codex",
      zhHantBody: "ChatGPT桌面版、Codex CLI與IDE擴充功能",
    },
    {
      slug: "connect/chatgpt",
      en: "Connect ChatGPT",
      ja: "ChatGPTをつなぐ",
      zhHans: "连接ChatGPT",
      zhHant: "連線ChatGPT",
      zhHantBody: "網頁版ChatGPT不會讀取ChatGPT桌面版的設定",
    },
    {
      slug: "connect/org",
      en: "Connect as a hiring team",
      ja: "採用チームでつなぐ",
      zhHans: "以招聘团队身份连接",
      zhHant: "以招募團隊身分連線",
      zhHantBody: "組織員工的連線URL以/mcp/org結尾",
    },
  ];

  for (const page of nativePages) {
    await desktop.goto(`${baseUrl}/docs/${page.slug}`);
    await chooseLocale(desktop, "Choose a language", "日本語", `/ja/docs/${page.slug}`);
    assert.equal(await desktop.locator("html").getAttribute("lang"), "ja");
    await desktop.getByRole("heading", { name: page.ja, exact: true }).waitFor();
    await chooseLocale(desktop, "言語を選択", "简体中文", `/zh-Hans/docs/${page.slug}`);
    assert.equal(await desktop.locator("html").getAttribute("lang"), "zh-Hans");
    await desktop.getByRole("heading", { name: page.zhHans, exact: true }).waitFor();
    assertNoVisibleMarkdownDelimiters(
      await desktop.locator("article").innerText(),
      `zh-Hans/${page.slug}`,
    );
    await chooseLocale(desktop, "选择语言", "繁體中文", `/zh-Hant/docs/${page.slug}`);
    assert.equal(await desktop.locator("html").getAttribute("lang"), "zh-Hant");
    await desktop.getByRole("heading", { name: page.zhHant, exact: true }).waitFor();
    const traditionalArticle = await desktop.locator("article").innerText();
    assert.ok(
      traditionalArticle.replaceAll(" ", "").includes(page.zhHantBody.replaceAll(" ", "")),
      `zh-Hant/${page.slug}: locale-specific visible body witness is missing`,
    );
    assertNoVisibleMarkdownDelimiters(traditionalArticle, `zh-Hant/${page.slug}`);
    await chooseLocale(desktop, "選擇語言", "English", `/docs/${page.slug}`);
    assert.equal(await desktop.locator("html").getAttribute("lang"), "en");
    await desktop.getByRole("heading", { name: page.en, exact: true }).waitFor();
  }

  const mobile = await browser.newPage({ ...devices["iPhone 13"] });
  for (const page of nativePages) {
    await mobile.goto(`${baseUrl}/docs/${page.slug}`);
    await mobile.waitForLoadState("networkidle");
    await chooseMobileLocale(
      mobile,
      "Open Sidebar",
      "Choose a language",
      "日本語",
      `/ja/docs/${page.slug}`,
    );
    assert.equal(await mobile.locator("html").getAttribute("lang"), "ja");
    await mobile.getByRole("heading", { name: page.ja, exact: true }).waitFor();
    await chooseMobileLocale(
      mobile,
      "サイドバーを開く",
      "言語を選択",
      "简体中文",
      `/zh-Hans/docs/${page.slug}`,
    );
    assert.equal(await mobile.locator("html").getAttribute("lang"), "zh-Hans");
    await mobile.getByRole("heading", { name: page.zhHans, exact: true }).waitFor();
    await chooseMobileLocale(
      mobile,
      "开启侧边栏",
      "选择语言",
      "繁體中文",
      `/zh-Hant/docs/${page.slug}`,
    );
    assert.equal(await mobile.locator("html").getAttribute("lang"), "zh-Hant");
    await mobile.getByRole("heading", { name: page.zhHant, exact: true }).waitFor();
    const mobileTraditionalArticle = await mobile.locator("article").innerText();
    assert.ok(
      mobileTraditionalArticle.replaceAll(" ", "").includes(page.zhHantBody.replaceAll(" ", "")),
      `mobile zh-Hant/${page.slug}: locale-specific visible body witness is missing`,
    );
    assertNoVisibleMarkdownDelimiters(mobileTraditionalArticle, `mobile zh-Hant/${page.slug}`);
    await chooseMobileLocale(mobile, "開啟側邊欄", "選擇語言", "English", `/docs/${page.slug}`);
    assert.equal(await mobile.locator("html").getAttribute("lang"), "en");
    await mobile.getByRole("heading", { name: page.en, exact: true }).waitFor();
  }
  const languages = [
    ["", "English", "Choose a language", "Open Sidebar"],
    ["/ja", "日本語", "言語を選択", "サイドバーを開く"],
    ["/zh-Hans", "简体中文", "选择语言", "开启侧边栏"],
    ["/zh-Hant", "繁體中文", "選擇語言", "開啟側邊欄"],
  ];
  async function atHeading(page, path, id) {
    await page.waitForURL(
      (url) => url.pathname === path && decodeURIComponent(url.hash.slice(1)) === id,
    );
    await page.waitForFunction((id) => {
      const target = document.getElementById(id);
      if (!target) return false;
      const { top, bottom } = target.getBoundingClientRect();
      return top >= 0 && bottom <= window.innerHeight;
    }, id);
  }

  await desktop.goto(`${baseUrl}/docs#guides-by-task`);
  await atHeading(desktop, "/docs", "guides-by-task");
  const missing = `${baseUrl}/docs/connect#${encodeURIComponent("接続urlはどこにあるか")}`;
  await desktop.goto(missing);
  await waitHydrated(desktop, "Choose a language", "日本語");
  assert.equal(desktop.url(), missing);
  await desktop.goBack();
  await atHeading(desktop, "/docs", "guides-by-task");
  await desktop.goto(`${baseUrl}/docs/mcp`);
  await waitHydrated(desktop, "Choose a language", "日本語");
  await desktop.evaluate(async () => {
    const changed = new Promise((resolve) =>
      window.addEventListener("hashchange", resolve, { once: true }),
    );
    location.hash = "get_usage_measurement";
    await changed;
  });
  assert.equal(desktop.url(), `${baseUrl}/docs/mcp#get_usage_measurement`);
  for (const screen of [desktop, mobile]) {
    for (const [slug, ids] of [
      ["previous-versions", ["job-webhooks", "求人用webhook", "职位webhook", "職缺webhook"]],
      ["getting-started", ["candidate-path", "候補者の道筋", "候选人的路径", "候選人的路徑"]],
      [
        "connect/org",
        [
          "the-url-is-different-from-the-candidate-url",
          "候補者とはurlが違います",
          "url与候选人不同",
          "url與候選人不同",
        ],
      ],
      ["mcp/match", languages.map(() => "input-schema")],
    ]) {
      await screen.goto(`${baseUrl}/docs/${slug}?q=staff&source=product#${ids[0]}`);
      for (const [i, [, , trigger, sidebar]] of languages.entries()) {
        const j = (i + 1) % languages.length;
        const [prefix, language] = languages[j];
        const path = `${prefix}/docs/${slug}`;
        if (screen === mobile) await chooseMobileLocale(screen, sidebar, trigger, language, path);
        else await chooseLocale(screen, trigger, language, path);
        await atHeading(screen, path, ids[j]);
        assert.equal(new URL(screen.url()).search, "?q=staff&source=product");
      }
    }
  }
  for (const screen of [desktop, mobile]) {
    for (const [i, [prefix, , trigger, sidebar]] of languages.entries()) {
      const [target, language] = languages[(i + 1) % languages.length];
      const index = `${prefix}/docs/mcp`;
      await screen.goto(`${baseUrl}${index}#match`);
      await waitHydrated(screen, trigger, language);
      const link = screen.locator("#match a");
      await link.focus();
      assert.ok(await link.evaluate((node) => document.activeElement === node));
      await link.press("Enter");
      await screen.waitForURL(`${baseUrl}${index}/match`);
      await screen.goto(`${baseUrl}${index}/match?source=product`);
      const nextIndex = `${target}/docs/mcp`;
      const destination = `${nextIndex}/match`;
      if (screen === mobile)
        await chooseMobileLocale(screen, sidebar, trigger, language, destination);
      else await chooseLocale(screen, trigger, language, destination);
      assert.equal(new URL(screen.url()).search, "?source=product");
      await screen.getByRole("heading", { name: "match", exact: true }).waitFor();
      await waitHydrated(screen, trigger, language);
      if (screen === mobile) await screen.locator("[data-toc-popover-trigger]").click();
      await screen.locator('a[href="#output-schema"]').filter({ visible: true }).click();
      await screen.waitForURL((url) => url.hash === "#output-schema");
      await screen.locator(`article a[href="${nextIndex}"]`).first().click();
      await screen.waitForURL(baseUrl + nextIndex);
      await screen.locator("#match a").waitFor();
    }
  }
  if (process.env.MW_DOCS_SCREENSHOT) {
    await mobile.screenshot({ path: process.env.MW_DOCS_SCREENSHOT, fullPage: true });
  }

  process.stdout.write("docs i18n browser verification passed\n");
} finally {
  try {
    await browser?.close();
  } finally {
    await owned?.stop();
  }
}
