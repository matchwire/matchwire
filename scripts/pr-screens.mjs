// Before and after of the screens a pull request changed, as one pull request
// artifact named `screens` (ADR-0275).
//
//   pnpm vrt:pr-screens prepare [--base origin/main] [--out <dir>]
//   pnpm vrt:pr-screens publish [--pr <number>] [--out <dir>]
//
// `prepare` reads the VRT baselines that differ between the merge base and
// HEAD, keeps the light desktop, mobile and tablet pictures, cuts each pair
// down to the rows that changed, uploads the cuts and writes `screens.md` with
// one line per screen left for the author. `publish` posts that file to the
// pull request of the current branch and prints the link for the PR body.
//
// A pull request that changed no baseline gets nothing: `prepare` says so and
// exits 0. Exit 1 is a failure to read, upload or post; it never judges the
// change, and `docs/rules/ship-issue.md` tells the author to go on without the
// artifact. Exit 2 is a wrong call. The same three calls done by hand are in
// that rule file.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const BASELINE_DIR = "apps/web-e2e/tests/vrt/__screenshots__";
export const ARTIFACT_NAME = "screens";
/** The line `prepare` leaves under each heading and `publish` refuses to post. */
export const PLACEHOLDER = "TODO: one sentence on what changed.";
/** Rows kept above and below the changed rows. */
export const PAD = 48;
/** Screens shown with pictures; the rest are named in one closing line. */
export const MAX_SCREENS = 12;

const VIEWPORTS = ["desktop", "mobile", "tablet"];
const NAME = /^(.+)-(desktop|mobile|tablet)-(light|dark)-linux\.png$/;

/** `page-jobs-list-desktop-light-linux.png` → its screen, viewport and theme. */
export function parseBaselineName(file) {
  const match = NAME.exec(file.split("/").pop() ?? "");
  return match ? { screen: match[1], viewport: match[2], theme: match[3] } : null;
}

/**
 * Group `git diff --name-status` rows into screens, light pictures only.
 * `status` is git's letter: A has no before, D has no after.
 */
export function groupScreens(rows) {
  const screens = new Map();
  for (const { status, path } of rows) {
    const parsed = parseBaselineName(path);
    if (parsed?.theme !== "light") continue;
    const shots = screens.get(parsed.screen) ?? [];
    shots.push({ viewport: parsed.viewport, path, before: status !== "A", after: status !== "D" });
    screens.set(parsed.screen, shots);
  }
  return [...screens.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([screen, shots]) => ({
      screen,
      shots: shots.sort((a, b) => VIEWPORTS.indexOf(a.viewport) - VIEWPORTS.indexOf(b.viewport)),
    }));
}

/**
 * The rows to keep from two raw RGBA pictures of one width: everything between
 * the equal rows at the top and the equal rows at the bottom, with PAD around
 * it. Returns null when the widths differ or no row differs.
 */
export function changedBand(before, after) {
  if (before.width !== after.width) return null;
  const stride = before.width * 4;
  const row = (image, y) => image.data.subarray(y * stride, (y + 1) * stride);
  const shorter = Math.min(before.height, after.height);
  let top = 0;
  while (top < shorter && row(before, top).equals(row(after, top))) top++;
  if (top === shorter && before.height === after.height) return null;
  let bottom = 0;
  while (
    bottom < shorter - top &&
    row(before, before.height - 1 - bottom).equals(row(after, after.height - 1 - bottom))
  ) {
    bottom++;
  }
  const from = Math.max(0, top - PAD);
  const cut = (height) => ({ top: from, height: Math.min(height, height - bottom + PAD) - from });
  return { before: cut(before.height), after: cut(after.height) };
}

const image = (label, url) => `![${label}](${url})`;

function shotMarkdown(shot) {
  const name = shot.viewport[0].toUpperCase() + shot.viewport.slice(1);
  const sides = [
    ["before", shot.beforeUrl],
    ["after", shot.afterUrl],
  ].filter(([, url]) => url);
  if (shot.viewport === "mobile" && sides.length === 2) {
    return [
      `| ${name}, before | ${name}, after |`,
      "| --- | --- |",
      `| ${image("before", shot.beforeUrl)} | ${image("after", shot.afterUrl)} |`,
    ].join("\n");
  }
  return sides.map(([side, url]) => `**${name}, ${side}**\n\n${image(side, url)}`).join("\n\n");
}

/** The artifact body: per screen a heading, one line and the pictures. */
export function renderMarkdown(screens, unshown = []) {
  const parts = screens.map(({ screen, shots }) =>
    [`## ${screen}`, PLACEHOLDER, ...shots.map(shotMarkdown)].join("\n\n"),
  );
  if (unshown.length > 0) parts.push(`Also changed: ${unshown.join(", ")}.`);
  return `${parts.join("\n\n")}\n`;
}

/** Two minutes: the longest of these calls is one `gh` request or one `git show`. */
const CHILD_TIMEOUT_MS = 120_000;

function run(command, args, input) {
  const result = spawnSync(command, args, {
    input,
    maxBuffer: 256 * 1024 * 1024,
    timeout: CHILD_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    const detail = result.stderr?.toString().trim() || result.error?.message || "";
    throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed: ${detail}`);
  }
  return result.stdout;
}

const text = (command, args) => run(command, args).toString().trim();

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) return null;
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

async function upload(file, name, repositoryId, token) {
  const url = new URL("https://uploads.github.com/user-attachments/assets");
  url.searchParams.set("name", name);
  url.searchParams.set("content_type", "image/png");
  url.searchParams.set("repository_id", String(repositoryId));
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/octet-stream",
    },
    body: file,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.url !== "string") {
    throw new Error(`upload of ${name} failed: HTTP ${response.status}`);
  }
  return body.url;
}

async function prepare({ base = "origin/main", out }) {
  const { default: sharp } = await import("sharp");
  const mergeBase = text("git", ["merge-base", base, "HEAD"]);
  const rows = text("git", [
    "diff",
    "--name-status",
    "--no-renames",
    mergeBase,
    "HEAD",
    "--",
    BASELINE_DIR,
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, path] = line.split("\t");
      return { status, path };
    });
  const all = groupScreens(rows);
  if (all.length === 0) {
    process.stdout.write("pr-screens: no light baseline changed, nothing to post\n");
    return 0;
  }
  const shown = all.slice(0, MAX_SCREENS);
  const repositoryId = text("gh", ["api", "repos/{owner}/{repo}", "--jq", ".id"]);
  const token = text("gh", ["auth", "token"]);
  mkdirSync(out, { recursive: true });
  const raw = async (ref, path) => {
    const { data, info } = await sharp(run("git", ["show", `${ref}:${path}`]))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  };
  for (const { screen, shots } of shown) {
    for (const shot of shots) {
      const before = shot.before ? await raw(mergeBase, shot.path) : null;
      const after = shot.after ? await raw("HEAD", shot.path) : null;
      const band = before && after ? changedBand(before, after) : null;
      for (const [side, picture] of [
        ["before", before],
        ["after", after],
      ]) {
        if (!picture) continue;
        const region = band?.[side] ?? { top: 0, height: picture.height };
        const name = `${screen}-${shot.viewport}-${side}.png`;
        const file = await sharp(picture.data, {
          raw: { width: picture.width, height: picture.height, channels: 4 },
        })
          .extract({ left: 0, top: region.top, width: picture.width, height: region.height })
          .png()
          .toBuffer();
        writeFileSync(join(out, name), file);
        shot[`${side}Url`] = await upload(file, name, repositoryId, token);
      }
    }
  }
  const target = join(out, "screens.md");
  writeFileSync(
    target,
    renderMarkdown(
      shown,
      all.slice(MAX_SCREENS).map(({ screen }) => screen),
    ),
  );
  process.stdout.write(
    `pr-screens: ${shown.length} screen(s) in ${target}\n` +
      `Give each heading the screen's name, replace each "${PLACEHOLDER}", then run: pnpm vrt:pr-screens publish\n`,
  );
  return 0;
}

function publish({ pr, out }) {
  const body = readFileSync(join(out, "screens.md"), "utf8");
  if (body.includes(PLACEHOLDER)) {
    process.stderr.write(`pr-screens: screens.md still holds "${PLACEHOLDER}"\n`);
    return 2;
  }
  const view = JSON.parse(
    text("gh", ["pr", "view", ...(pr ? [pr] : []), "--json", "number,url,headRefOid"]),
  );
  const posted = JSON.parse(
    run(
      "gh",
      [
        "api",
        "-X",
        "PUT",
        `repos/{owner}/{repo}/pulls/${view.number}/artifacts/${ARTIFACT_NAME}`,
        "--input",
        "-",
      ],
      JSON.stringify({ type: "generic", body, commit_oid: view.headRefOid }),
    ).toString(),
  );
  process.stdout.write(`[before and after](${view.url}/artifacts/${posted.number})\n`);
  return 0;
}

export async function main(argv) {
  const [command, ...rest] = argv;
  const options = flags(rest);
  if (!["prepare", "publish"].includes(command) || !options) {
    process.stderr.write(
      "usage: pnpm vrt:pr-screens prepare [--base <ref>] [--out <dir>]\n" +
        "       pnpm vrt:pr-screens publish [--pr <number>] [--out <dir>]\n",
    );
    return 2;
  }
  options.out ??= join(text("git", ["rev-parse", "--show-toplevel"]), "artifacts", "pr-screens");
  try {
    return command === "prepare" ? await prepare(options) : publish(options);
  } catch (error) {
    process.stderr.write(`pr-screens: ${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
