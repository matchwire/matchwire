import { sitemapFromAvailability } from "@/lib/i18n";
import { localeAvailability } from "@/lib/source";
import type { MetadataRoute } from "next";

export default function sitemap(): MetadataRoute.Sitemap {
  return sitemapFromAvailability(localeAvailability);
}
