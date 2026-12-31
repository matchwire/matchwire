import { resolveBrand } from "../brand.server";

/**
 * PWA manifest as a resource route (audit G10): `theme_color` /
 * `background_color` follow the resolved instance brand background
 * (`MW_BRAND_BG*`), which a static `public/site.webmanifest` could not. On an
 * unset instance the payload is field-equal to the retired static file. The
 * icon set stays the committed default-color assets — operators re-generate
 * them with `pnpm brand` (docs/brand/README.md).
 */
export function loader() {
  const brand = resolveBrand();
  return Response.json(
    {
      name: "matchwire",
      short_name: "matchwire",
      icons: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
        {
          src: "/icon-512-maskable.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
      theme_color: brand.themeColorLight,
      background_color: brand.themeColorLight,
      display: "standalone",
      start_url: "/",
    },
    { headers: { "Content-Type": "application/manifest+json" } },
  );
}
