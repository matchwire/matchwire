import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const VRT_FONT_CONTRACT = {
  packageName: "fonts-noto-cjk",
  // The exact `fonts-noto-cjk` version the committed VRT baselines were rendered
  // with. Pinned like `platformFamily`: same family and same file can
  // still ship different glyphs across versions, so preflight asserts this before
  // Chromium starts instead of letting the drift surface as an unexplained
  // baseline diff. Bump it only together with re-taken baselines (ADR-0097).
  packageVersion: "1:20230817+repack1-3",
  requestedFamily: "Noto Sans JP",
  platformFamily: "Noto Sans CJK JP",
  configFile: resolve(HERE, "../fontconfig/vrt-fonts.conf"),
  productStack:
    '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", Meiryo, system-ui, -apple-system, sans-serif',
} as const;

export function renderVrtFontconfig(): string {
  return `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="no">/etc/fonts/fonts.conf</include>
  <alias binding="strong">
    <family>${VRT_FONT_CONTRACT.requestedFamily}</family>
    <prefer>
      <family>${VRT_FONT_CONTRACT.platformFamily}</family>
    </prefer>
  </alias>
</fontconfig>
`;
}

export function assertTrackedVrtFontconfig(): void {
  const actual = readFileSync(VRT_FONT_CONTRACT.configFile, "utf8");
  const expected = renderVrtFontconfig();
  if (actual !== expected) {
    throw new Error(
      `[vrt-font] tracked fontconfig drifted from the typed contract: expected=${VRT_FONT_CONTRACT.configFile}`,
    );
  }
}

export function isVrtFontProbeRecordFile(file: string): boolean {
  return /^slot-\d+\.json$/.test(file);
}
