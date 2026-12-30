import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import PublicBookingShell from "@/components/public/PublicBookingShell";
import PublicAvailabilityCard from "@/components/public/PublicAvailabilityCard";
import ProductPhotoCarousel from "@/components/public/ProductPhotoCarousel";
import { publicProductSeoPath, publicSeoUrl } from "@/lib/seo/public-site";
import {
  getPublicCatalogCategories,
  getPublicProductBySlug,
} from "@/lib/customer/public-catalog";

type PageParams = Promise<{
  slug: string;
}>;

type SearchParams = Promise<{
  date?: string;
}>;

function money(value: number | null | undefined) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Number(value || 0));
}

function dimension(value: number | null | undefined) {
  if (!value || value <= 0) return null;
  return `${value} ft`;
}

function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export async function generateMetadata({
  params,
}: {
  params: PageParams;
}): Promise<Metadata> {
  const { slug } = await params;
  const product = await getPublicProductBySlug(slug);

  return {
    title: product
      ? product.public_title || product.name
      : "Rental",
    description:
      product?.short_description ||
      product?.description ||
      "Bounce Party LA rental details.",
    robots: { index: Boolean(product), follow: true },
    alternates: {
      canonical: publicProductSeoPath(product?.public_slug || slug),
    },
    openGraph: product?.image_url
      ? {
          images: [
            {
              url: product.image_url,
              alt: product.public_title || product.name,
            },
          ],
        }
      : undefined,
  };
}

export default async function PublicProductPage({
  params,
  searchParams,
}: {
  params: PageParams;
  searchParams: SearchParams;
}) {
  const { slug } = await params;
  const query = await searchParams;

  const selectedDate = validDate(String(query.date || ""))
    ? String(query.date)
    : "";

  const product = await getPublicProductBySlug(slug);
  if (!product) notFound();

  const categories = await getPublicCatalogCategories();
  const category =
    categories.find((item) => item.id === product.category_id) || null;

  const title = product.public_title || product.name;
  const canonicalUrl = publicSeoUrl(publicProductSeoPath(product.public_slug || slug));
  const productStructuredData = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: title,
    description:
      product.short_description ||
      product.description ||
      "Bounce Party LA rental.",
    url: canonicalUrl,
    ...(product.image_url ? { image: [product.image_url] } : {}),
    offers: {
      "@type": "Offer",
      priceCurrency: "USD",
      price: Number(product.base_price || 0).toFixed(2),
      url: canonicalUrl,
    },
  };

  const details = [
    product.setup_width_ft || product.setup_length_ft
      ? {
          label: "Setup area",
          value: [
            dimension(product.setup_width_ft),
            dimension(product.setup_length_ft),
          ]
            .filter(Boolean)
            .join(" × "),
        }
      : null,
    product.setup_height_ft
      ? { label: "Height", value: dimension(product.setup_height_ft) }
      : null,
    product.max_capacity
      ? { label: "Capacity", value: `Up to ${product.max_capacity}` }
      : null,
    product.min_age || product.max_age
      ? {
          label: "Age",
          value:
            product.min_age && product.max_age
              ? `${product.min_age}–${product.max_age}`
              : product.min_age
                ? `${product.min_age}+`
                : `Up to ${product.max_age}`,
        }
      : null,
    product.power_requirements
      ? { label: "Power", value: product.power_requirements }
      : null,
    product.setup_surface
      ? { label: "Surface", value: product.setup_surface }
      : null,
  ].filter(Boolean) as Array<{
    label: string;
    value: string | null;
  }>;

  return (
    <PublicBookingShell>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(productStructuredData),
        }}
      />
      <main className="mx-auto w-full max-w-7xl px-4 pb-28 pt-6 sm:px-6 sm:pb-10 sm:pt-10">
        <div className="flex flex-wrap items-center gap-2 text-sm text-black/50">
          <Link href="/catalog" className="font-semibold text-[#6f5936]">
            Rentals
          </Link>

          {category && (
            <>
              <span>/</span>
              <Link
                href={`/catalog/${encodeURIComponent(category.slug)}`}
                className="font-semibold text-[#6f5936]"
              >
                {category.name}
              </Link>
            </>
          )}

          <span>/</span>
          <span className="truncate">{title}</span>
        </div>

        <section className="mt-4 grid gap-5 xl:grid-cols-[1.15fr_0.85fr]">
          <div>
            <div className="overflow-hidden rounded-[28px] border border-black/10 bg-white shadow-[0_18px_55px_rgba(0,0,0,0.045)]">
              <ProductPhotoCarousel
                title={title}
                imageUrl={product.image_url}
                galleryUrls={product.gallery_urls || []}
              />
            </div>

            {product.description && (
              <section className="mt-5 rounded-[28px] border border-black/10 bg-white p-5 sm:p-7">
                <h2 className="text-lg font-semibold">About this rental</h2>
                <p className="mt-3 whitespace-pre-wrap text-sm leading-7 text-black/65">
                  {product.description}
                </p>
              </section>
            )}
          </div>

          <aside className="space-y-4">
            <section className="rounded-[28px] border border-black/10 bg-white p-5 shadow-[0_18px_55px_rgba(0,0,0,0.045)] sm:p-7">
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-[#9a723e]">
                Rental
              </div>

              <h1 className="mt-2 text-3xl font-semibold tracking-[-0.04em]">
                {title}
              </h1>

              <p className="mt-3 text-sm leading-6 text-black/60">
                {product.short_description ||
                  "Choose your date and continue to booking."}
              </p>

              <div className="mt-5 rounded-2xl bg-[#f7f3ed] p-4">
                <div className="text-xs font-semibold uppercase tracking-[0.12em] text-black/40">
                  Starting at
                </div>
                <div className="mt-1 text-2xl font-bold">
                  {money(product.base_price)}
                </div>
              </div>

              <PublicAvailabilityCard
                productId={product.id}
                initialDate={selectedDate}
                initialStartTime="10:00"
                initialEndTime="18:00"
              />
            </section>

            {details.length > 0 && (
              <section className="rounded-[28px] border border-black/10 bg-white p-5 sm:p-6">
                <h2 className="text-sm font-semibold">Details</h2>

                <div className="mt-3 divide-y divide-black/5">
                  {details.map((detail) => (
                    <div
                      key={detail.label}
                      className="flex items-center justify-between gap-4 py-3 text-sm"
                    >
                      <span className="text-black/50">{detail.label}</span>
                      <span className="text-right font-semibold">
                        {detail.value}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </aside>
        </section>
      </main>

    </PublicBookingShell>
  );
}
