import type { MetadataRoute } from "next";
import { publicSeoUrl } from "@/lib/seo/public-site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/admin/", "/account/", "/driver/", "/api/", "/book/", "/booking/"],
    },
    sitemap: publicSeoUrl("/sitemap.xml"),
  };
}
