import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MCP_SERVER_ICONS, MCP_SERVER_WEBSITE_URL } from "./branding";

describe("server branding", () => {
  it("the embedded icon data URI is apps/web's icon-192.png byte-for-byte", () => {
    const [icon] = MCP_SERVER_ICONS;
    const base64 = icon?.src.replace("data:image/png;base64,", "");
    expect(icon?.src).toMatch(/^data:image\/png;base64,/);
    expect(base64).toBeTruthy();
    const canonical = readFileSync(
      fileURLToPath(new URL("../../../apps/web/public/icon-192.png", import.meta.url)),
    );
    expect(Buffer.from(base64 ?? "", "base64").equals(canonical)).toBe(true);
  });

  it("declares the PNG contract clients MUST support, sized, with the product website", () => {
    expect(MCP_SERVER_ICONS).toHaveLength(1);
    expect(MCP_SERVER_ICONS[0]).toMatchObject({
      mimeType: "image/png",
      sizes: ["192x192"],
    });
    expect(MCP_SERVER_WEBSITE_URL).toBe("https://matchwire.dev");
  });
});
