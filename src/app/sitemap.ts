export const dynamic = "force-dynamic";

import type { MetadataRoute } from "next";

import {
  getPublicCatalogCategories,
  getPublicCatalogProducts,
} from "@/lib/customer/public-catalog";

import { publicCategorySeoPath, publicProductSeoPath, publicSeoUrl } from "@/lib/seo/public-site";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [categories, products] = await Promise.all([
    getPublicCatalogCategories().catch(() => []),
    getPublicCatalogProducts().catch(() => []),
  ]);

  return [
    { url: publicSeoUrl("/"), changeFrequency: "weekly", priority: 1 },
    { url: publicSeoUrl("/catalog"), changeFrequency: "weekly", priority: 0.9 },
    { url: publicSeoUrl("/Blog"), changeFrequency: "monthly", priority: 0.6 },
    { url: publicSeoUrl("/customdecor"), changeFrequency: "monthly", priority: 0.5 },
    { url: publicSeoUrl("/PrivacyPolicy"), changeFrequency: "yearly", priority: 0.3 },
    { url: publicSeoUrl("/TermsOfService"), changeFrequency: "yearly", priority: 0.3 },
    ...categories.map((category) => ({
      url: publicSeoUrl(publicCategorySeoPath(category.slug)),
      changeFrequency: "weekly" as const,
      priority: 0.8,
    })),
    ...products.map((product) => ({
      url: publicSeoUrl(publicProductSeoPath(product.public_slug)),
      changeFrequency: "weekly" as const,
      priority: 0.7,
    })),
  ];
}
