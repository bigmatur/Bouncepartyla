// Canonical public SEO origin only. Do not use for auth, checkout, API or webhooks.
export const PUBLIC_SEO_ORIGIN = "https://bouncepartyla.com";

export function publicSeoUrl(path: `/${string}`): string {
  return `${PUBLIC_SEO_ORIGIN}${path}`;
}

export function publicProductSeoPath(slug: string): `/product/${string}` {
  return `/product/${encodeURIComponent(slug)}`;
}

export function publicCategorySeoPath(slug: string): `/catalog/${string}` {
  return `/catalog/${encodeURIComponent(slug)}`;
}
