import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { micromark, parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { mdxjs } from "micromark-extension-mdxjs";
import { parseFragment } from "parse5";

const CONTENT = join(dirname(fileURLToPath(import.meta.url)), "..", "content", "docs");
const PAGE_NAMES = ["index", "claude", "codex", "chatgpt", "patrol", "org"];
// A child handed stdin and awaited synchronously ends on its own timeout: no
// test time limit reaches a body blocked in a sync child (docs/decisions/0178).
const CHILD_TIMEOUT_MS = 150_000;

function stripFrontmatter(text) {
  const match = text.match(/^---\n[\s\S]*?\n---\n/);
  return match ? text.slice(match[0].length) : text;
}

const TOP_LEVEL_PROSE_CONTAINERS = new Set(["blockQuote", "listOrdered", "listUnordered"]);
const HARD_BREAKS = new Set(["hardBreakEscape", "hardBreakTrailing"]);

function topLevelProseSoftLineEndings(markdown) {
  const frontmatter = markdown.match(/^---\n[\s\S]*?\n---\n/);
  const body = frontmatter ? markdown.slice(frontmatter[0].length) : markdown;
  const lineOffset = frontmatter ? frontmatter[0].split("\n").length - 1 : 0;
  const events = postprocess(
    parse({ extensions: [gfm()] })
      .document()
      .write(preprocess()(body, undefined, true)),
  );
  const active = [];
  const violations = [];
  for (const [index, event] of events.entries()) {
    const [kind, token] = event;
    if (kind === "enter") {
      if (
        token.type === "lineEnding" &&
        active.some(({ type }) => type === "paragraph") &&
        !active.some(({ type }) => TOP_LEVEL_PROSE_CONTAINERS.has(type)) &&
        !HARD_BREAKS.has(events[index - 1]?.[1].type)
      ) {
        violations.push({ line: token.start.line + lineOffset, column: token.start.column });
      }
      active.push(token);
    } else {
      assert.equal(active.pop(), token, `micromark emitted unbalanced ${token.type} events`);
    }
  }
  return violations;
}

function assertNoSoftLineEndings(file, markdown) {
  const violations = topLevelProseSoftLineEndings(markdown);
  assert.equal(
    violations.length,
    0,
    `${file}: top-level prose soft line ending at ${violations
      .map(({ line, column }) => `${line}:${column}`)
      .join(", ")}`,
  );
}

// Per locale, the wording no connect page may carry, each with the label its
// failure names.
const FORBIDDEN = {
  en: [
    { label: "retired authorization claim", pattern: /is not available yet/ },
    { label: "API key prefix", pattern: /mw_sk_/i },
    { label: "bearer credential", pattern: /\bbearer\b/i },
    {
      label: "Authorization header",
      pattern: /\bauthorization\s*:/i,
    },
    {
      label: "key-paste instruction",
      pattern: /\bpaste\b[^\n.!?]{0,40}\bkey\b/i,
    },
    { label: "watching", pattern: /\bwatching\b/i },
    { label: "surveillance", pattern: /\bsurveillance\b/i },
    {
      label: "automatic execution",
      pattern: /\bautomatic\s+execution\b/i,
    },
    {
      label: "intent and delegation",
      pattern: /\bintent and delegation\b/i,
    },
    { label: "own agent", pattern: /\bown agent\b/i },
    { label: "matching verb", pattern: /\bmatching verb\b/i },
    {
      label: "what it may move forward",
      pattern: /\bwhat it may move forward\b/i,
    },
  ],
  ja: [
    "mw_sk_",
    "Bearer",
    "Authorization:",
    "見" + "張",
    "監" + "視",
    "自動" + "実行",
    "意欲と任せ方",
    "任せた動詞",
    "matchwire内の代理人",
    "任せた範囲で進められる",
    "は準備中です",
  ].map((token) => ({ label: token, pattern: new RegExp(token) })),
  "zh-Hans": [
    { label: "retired authorization claim", pattern: /尚未提供/ },
    { label: "API key prefix", pattern: /mw_sk_/i },
    { label: "bearer credential", pattern: /\bbearer\b/i },
    {
      label: "Authorization header",
      pattern: /\bauthorization\s*:/i,
    },
    {
      label: "key-paste instruction",
      pattern: /粘贴[^\n。！？]{0,40}(?:密钥|钥匙)/,
    },
    { label: "watching", pattern: /监视/ },
    { label: "surveillance", pattern: /监控/ },
    { label: "automatic execution", pattern: /自动执行/ },
    { label: "intent and delegation", pattern: /意愿和委托方式/ },
    { label: "own agent", pattern: /matchwire自己的代理/ },
    { label: "matching verb", pattern: /动词委托/ },
    { label: "what it may move forward", pattern: /它可以推进的/ },
  ],
  "zh-Hant": [
    { label: "retired authorization claim", pattern: /尚未提供/ },
    { label: "API key prefix", pattern: /mw_sk_/i },
    { label: "bearer credential", pattern: /\bbearer\b/i },
    {
      label: "Authorization header",
      pattern: /\bauthorization\s*:/i,
    },
    {
      label: "key-paste instruction",
      pattern: /(?:貼上[^\n。！？]{0,40}(?:金鑰|密鑰)|(?:金鑰|密鑰)[^\n。！？]{0,40}貼上)/,
    },
    { label: "watching", pattern: /監看/ },
    { label: "surveillance", pattern: /監視/ },
    { label: "automatic execution", pattern: /自動執行/ },
    { label: "intent and delegation", pattern: /意願與委託方式/ },
    { label: "own agent", pattern: /matchwire自己的代理/ },
    { label: "matching verb", pattern: /動詞委託/ },
    { label: "what it may move forward", pattern: /它可以推進的/ },
  ],
};

function textContent(node) {
  if (node.nodeName === "#text") return node.value;
  return (node.childNodes ?? []).map(textContent).join("");
}

function visibleDocument(markdown) {
  return parseFragment(micromark(stripFrontmatter(markdown), { extensions: [gfm(), mdxjs()] }));
}

function codeSnippets(markdown, language) {
  const snippets = [];
  function visit(node) {
    if (node.nodeName === "code") {
      const value = textContent(node).trim();
      const classes = node.attrs?.find(({ name }) => name === "class")?.value ?? "";
      if (
        classes.split(" ").includes(`language-${language}`) ||
        (language === "sh" && value.startsWith("claude mcp add "))
      ) {
        snippets.push(value);
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  visit(visibleDocument(markdown));
  return snippets;
}

const shellSnippets = (markdown) => codeSnippets(markdown, "sh");

function forbiddenIn(text, forbidden) {
  return forbidden.filter(({ pattern }) => pattern.test(text)).map(({ label }) => label);
}

for (const locale of ["en", "ja", "zh-Hans", "zh-Hant"]) {
  const connect = join(CONTENT, locale, "connect");

  for (const name of PAGE_NAMES) {
    const raw = readFileSync(join(connect, `${name}.mdx`), "utf8");

    test(`manual ${locale}/${name}: no forbidden credential or agency wording`, () => {
      assert.deepEqual(forbiddenIn(raw, FORBIDDEN[locale]), []);
    });

    test(`manual ${locale}/${name}: top-level prose has no soft line ending`, () => {
      assertNoSoftLineEndings(`${locale}/${name}.mdx`, raw);
    });
  }
}

for (const locale of ["en", "zh-Hans", "zh-Hant"]) {
  test(`manuals ${locale}: every shell snippet parses as a shell command`, () => {
    const snippets = PAGE_NAMES.flatMap((name) =>
      shellSnippets(readFileSync(join(CONTENT, locale, "connect", `${name}.mdx`), "utf8")),
    );
    assert.ok(snippets.length > 0, `${locale}: no shell snippet was read`);
    for (const snippet of snippets) {
      const parsed = spawnSync("/bin/sh", ["-n"], {
        input: snippet,
        encoding: "utf8",
        timeout: CHILD_TIMEOUT_MS,
      });
      assert.equal(parsed.status, 0, `${snippet}: ${parsed.stderr}`);
    }
  });
}

test("Traditional Chinese Codex TOML preserves the exact grammar-safe placeholder", () => {
  const raw = readFileSync(join(CONTENT, "zh-Hant", "connect", "codex.mdx"), "utf8");
  assert.deepEqual(codeSnippets(raw, "toml"), ['[mcp_servers.matchwire]\nurl = "CONNECTION_URL"']);
  assert.notDeepEqual(
    codeSnippets(raw.replace('url = "CONNECTION_URL"', 'url = "BROKEN_URL"'), "toml"),
    ['[mcp_servers.matchwire]\nurl = "CONNECTION_URL"'],
  );
});
