import { execFileSync } from "node:child_process";
import { VRT_FONT_CONTRACT } from "./vrt-font-contract.ts";

interface FontMatch {
  families: string[];
  file: string;
}

export interface LinuxFontSnapshot {
  packageStatus: string;
  packageVersion: string;
  listedFonts: FontMatch[];
  requestedMatch: FontMatch;
  platformMatch: FontMatch;
}

export type FontCommandRunner = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => string;

const runCommand: FontCommandRunner = (command, args, env) =>
  execFileSync(command, [...args], { encoding: "utf8", env });
const DPKG_QUERY_FORMAT = ["-f=", "$", "{Status}", "\\t", "$", "{Version}", "\\n"].join("");
const NOTO_FONT_FILE_RE = /noto/i;

function parseFontRows(output: string): FontMatch[] {
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [family = "", file = ""] = line.split("\t");
      return {
        families: family
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        file: file.trim(),
      };
    });
}

const REINSTALL_RECOVERY = `sudo apt-get install ${VRT_FONT_CONTRACT.packageName} && pnpm --filter @matchwire/web-e2e test:vrt`;
// Re-installing cannot fix a version mismatch, so this arm carries its own
// two-step recovery instead of the reinstall one.
const VERSION_RECOVERY = `(1) re-take the VRT baselines on this version per ADR-0097 (two independent same-head runs must produce identical SHA-256 manifests), then (2) update VRT_FONT_CONTRACT.packageVersion in the same PR`;

function fail(
  reason: string,
  snapshot: LinuxFontSnapshot,
  recovery: string = REINSTALL_RECOVERY,
): never {
  throw new Error(
    `[vrt-font] ${reason}; package=${VRT_FONT_CONTRACT.packageName}; expected=${VRT_FONT_CONTRACT.platformFamily}; actual=${JSON.stringify(snapshot)}; recovery=${recovery}`,
  );
}

export function validateLinuxFontSnapshot(snapshot: LinuxFontSnapshot): void {
  if (snapshot.packageStatus !== "install ok installed") {
    fail(`package expected=installed actual=${snapshot.packageStatus || "missing"}`, snapshot);
  }
  // Exact string comparison on purpose: no ranges, no prefixes, no epoch
  // stripping. The "unknown" sentinel from a short dpkg-query row must fail too.
  if (snapshot.packageVersion !== VRT_FONT_CONTRACT.packageVersion) {
    fail(
      `package version expected=${VRT_FONT_CONTRACT.packageVersion} actual=${snapshot.packageVersion || "unknown"}`,
      snapshot,
      VERSION_RECOVERY,
    );
  }
  const listed = snapshot.listedFonts.some(
    ({ families, file }) =>
      families.includes(VRT_FONT_CONTRACT.platformFamily) && NOTO_FONT_FILE_RE.test(file),
  );
  if (!listed) fail("fc-list has no matching Noto platform family/file", snapshot);

  const requestedIsPlatform = snapshot.requestedMatch.families.includes(
    VRT_FONT_CONTRACT.platformFamily,
  );
  if (!requestedIsPlatform) fail("strong alias did not resolve to the platform family", snapshot);
  if (!snapshot.platformMatch.families.includes(VRT_FONT_CONTRACT.platformFamily)) {
    fail("platform family resolved to a different actual family", snapshot);
  }
  if (
    snapshot.requestedMatch.file !== snapshot.platformMatch.file ||
    !NOTO_FONT_FILE_RE.test(snapshot.requestedMatch.file)
  ) {
    fail("requested/platform family files differ or are not Noto", snapshot);
  }
}

export function runLinuxFontPreflight(
  env: NodeJS.ProcessEnv,
  runner: FontCommandRunner = runCommand,
): LinuxFontSnapshot {
  const unavailable: LinuxFontSnapshot = {
    packageStatus: "missing",
    packageVersion: "unknown",
    listedFonts: [],
    requestedMatch: { families: [], file: "" },
    platformMatch: { families: [], file: "" },
  };
  if (env.FONTCONFIG_FILE !== VRT_FONT_CONTRACT.configFile) {
    fail(
      `process-local fontconfig is not active (actual=${env.FONTCONFIG_FILE ?? "missing"})`,
      unavailable,
    );
  }
  let packageOutput: string;
  try {
    packageOutput = runner(
      "dpkg-query",
      ["-W", DPKG_QUERY_FORMAT, VRT_FONT_CONTRACT.packageName],
      env,
    ).trim();
  } catch {
    fail("package query failed", unavailable);
  }
  const [packageStatus = "missing", packageVersion = "unknown"] = packageOutput.split("\t");
  const partial = { ...unavailable, packageStatus, packageVersion };
  const query = (command: string, args: readonly string[]) => {
    try {
      return runner(command, args, env);
    } catch {
      fail(`${command} query failed`, partial);
    }
  };
  const fontFormat = "%{family}\\t%{file}\\n";
  const listedFonts = parseFontRows(
    query("fc-list", ["-f", fontFormat, `:family=${VRT_FONT_CONTRACT.platformFamily}:lang=ja`]),
  );
  const requestedMatch = parseFontRows(
    query("fc-match", ["-f", fontFormat, `${VRT_FONT_CONTRACT.requestedFamily}:lang=ja`]),
  )[0] ?? { families: [], file: "" };
  const platformMatch = parseFontRows(
    query("fc-match", ["-f", fontFormat, `${VRT_FONT_CONTRACT.platformFamily}:lang=ja`]),
  )[0] ?? { families: [], file: "" };
  const snapshot = {
    packageStatus,
    packageVersion,
    listedFonts,
    requestedMatch,
    platformMatch,
  };
  validateLinuxFontSnapshot(snapshot);
  console.log(
    `[vrt-font] package=${VRT_FONT_CONTRACT.packageName} version=${packageVersion} requested=${VRT_FONT_CONTRACT.requestedFamily} family=${platformMatch.families.join(",")} file=${platformMatch.file}`,
  );
  return snapshot;
}
