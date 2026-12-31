#!/usr/bin/env node
// PostToolUse formatter: format ONLY the files the tool call just
// edited. The previous hook ran `biome format --write … .` over the whole
// repository on every edit — rewriting unrelated dirty files — and `|| true`
// swallowed every failure invisibly.
//
// The dependency bootstrap (ensure-deps) runs FIRST, before any payload
// parsing: the §2 guarantee ("install completes right after the first write")
// must hold even when the payload names no file.
//
// Edited files are collected from the hook payload per runtime:
//   - Claude Write/Edit/MultiEdit: `tool_input.file_path`.
//   - Codex apply_patch: the patch grammar travels as a string value inside
//     `tool_input` — every `*** Update File:` / `*** Add File:` /
//     `*** Move to:` (rename destination) line names an edited path (relative
//     to the payload's cwd). Verified against the codex 0.145 binary's hook
//     wire schema (hook_event_name / tool_input / cwd).
//
// Contract:
//   exit 0 — formatted the edited files, or deliberately skipped (no edited
//            file derivable from the payload, file outside the checkout, file
//            deleted, config-ignored path, concurrent install); every skip but
//            a deleted file's says so on stderr.
//   exit 2 — the formatter (or the dependency bootstrap it needs) failed:
//            stderr is fed back to the model as a warning (PostToolUse exit 2
//            is non-blocking — the edit already happened).
// The formatters are the consumer's `harness.config.mjs` (`formatters`, rows
// of { extensions?, command } tried in order) under its `launcher`;
// the public defaults mirror `pnpm format` (prettier formats md/yaml, biome the
// rest). A file no row takes is a stated skip.
// Test seam: MW_FORMAT_CMD overrides the formatter command whole, launcher
// included (whitespace-split, no shell; the file path is appended as the last
// argument).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { ensureDeps, installLine } from "./ensure-deps.mjs";
import { loadHarnessConfig, readHookInput, resolveRepoRoot } from "./hook-common.mjs";

// Walk tool_input for string values (bounded depth — payload shapes vary per
// runtime and we only need the patch text, wherever it sits).
function* stringValues(value, depth = 0) {
  if (value == null || depth > 4) return;
  if (typeof value === "string") {
    yield value;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* stringValues(item, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const item of Object.values(value)) yield* stringValues(item, depth + 1);
}

function collectEditedFiles(toolInput) {
  const files = [];
  if (typeof toolInput?.file_path === "string" && toolInput.file_path.length > 0) {
    files.push(toolInput.file_path);
  }
  for (const text of stringValues(toolInput)) {
    if (!text.includes("*** Begin Patch")) continue;
    // A rename is `*** Update File: old` + `*** Move to: new` — the content
    // lands at the DESTINATION, so collect it too; the old path no longer
    // exists at hook time and falls out via the existsSync skip below.
    for (const match of text.matchAll(/^\*{3} (?:Update File|Add File|Move to): (.+)$/gm)) {
      files.push(match[1].trim());
    }
  }
  return [...new Set(files)];
}

const hookInput = readHookInput();
const root = resolveRepoRoot(hookInput.cwd);

// The consumer's values, read before the bootstrap they configure. A
// config the reader rejects is model-visible like a formatter failure (exit 2),
// naming the file and the key, and formats nothing.
let config;
try {
  config = await loadHarnessConfig(root);
} catch (error) {
  process.stderr.write(`format-changed: ${error.message}\n`);
  process.exit(2);
}
const { launcher, formatters } = config;

const deps = ensureDeps(root, config);
if (!deps.ok) {
  process.stderr.write(
    `format-changed: dependency bootstrap failed — nothing formatted. Run \`${installLine(config)}\` and re-save.\n${deps.detail ?? ""}\n`,
  );
  process.exit(2);
}
if (deps.action === "locked") {
  process.stderr.write(
    "format-changed: an install is still running — nothing formatted; re-save after it finishes.\n",
  );
  process.exit(0);
}

const edited = collectEditedFiles(hookInput.tool_input);
if (edited.length === 0) {
  process.stderr.write("format-changed: no edited file in the hook input — nothing formatted.\n");
  process.exit(0);
}

// Relative paths (apply_patch) resolve against the payload's cwd — the
// session dir the edit happened in — not the repo root they may sit above.
const base = typeof hookInput.cwd === "string" && hookInput.cwd.length > 0 ? hookInput.cwd : root;
let failed = false;
for (const file of edited) {
  const target = resolve(base, file);
  if (relative(root, target).startsWith("..")) {
    process.stderr.write(`format-changed: ${target} is outside ${root} — skipped.\n`);
    continue;
  }
  if (!existsSync(target)) continue; // deleted since the edit — nothing to format

  // The first row whose extensions hold the file's (lower-cased, no dot); a
  // row without extensions takes every other file.
  const extension = extname(target).slice(1).toLowerCase();
  const row = formatters.find(
    (candidate) => candidate.extensions === undefined || candidate.extensions.includes(extension),
  );
  if (row === undefined) {
    const kind = extension.length > 0 ? `.${extension}` : "a file without an extension";
    process.stderr.write(
      `format-changed: no formatter for ${kind} in the config — ${target} skipped.\n`,
    );
    continue;
  }
  const cmd = process.env.MW_FORMAT_CMD || `${launcher} ${row.command}`.trim();
  const [file_, ...args] = cmd.split(/\s+/).filter(Boolean);
  const result = spawnSync(file_, [...args, target], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = result.error
    ? result.error.message
    : `${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd().slice(-2000);
  // biome exits 1 when the path is ignored by its config ("No files were
  // processed") — an intentional skip, not a formatter failure.
  const isConfigIgnored =
    !result.error && result.status !== 0 && /No files were processed/.test(output);
  if (isConfigIgnored) {
    process.stderr.write(
      `format-changed: ${target} is ignored by the formatter config — skipped.\n`,
    );
    continue;
  }
  if (result.error || result.status !== 0) {
    process.stderr.write(`format-changed: \`${cmd}\` failed on ${target}:\n${output}\n`);
    failed = true;
  }
}
process.exit(failed ? 2 : 0);
