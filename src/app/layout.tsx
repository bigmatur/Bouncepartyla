import type { Metadata } from "next";
import { PUBLIC_SEO_ORIGIN } from "@/lib/seo/public-site";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(PUBLIC_SEO_ORIGIN),
  title: {
    default: "Bounce Party LA | Modern Party Rentals",
    template: "%s | Bounce Party LA",
  },
  description:
    "Modern bounce houses, soft play, bubble houses and party rentals in Los Angeles.",
  // Only public pages opt in to indexing via their own metadata.
  robots: { index: false, follow: true },
  openGraph: {
    type: "website",
    siteName: "Bounce Party LA",
    title: "Bounce Party LA | Modern Party Rentals",
    description:
      "Modern bounce houses, soft play, bubble houses and party rentals in Los Angeles.",
  },
  twitter: {
    card: "summary",
    title: "Bounce Party LA | Modern Party Rentals",
    description:
      "Modern bounce houses, soft play, bubble houses and party rentals in Los Angeles.",
  },
  verification: {
    google: "wnVQFap2MOkILLPhsuryVzyLTUnBiXL4e61MaAWM0TE",
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
