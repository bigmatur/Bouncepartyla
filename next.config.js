/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  eslint: {
    ignoreDuringBuilds: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "pzpnxexubweqseotnixv.supabase.co",
      },
    ],
  },
  async redirects() {
    return [
      { source: "/BubbleHouse", destination: "/catalog/bubble-house", permanent: true },
      { source: "/slidecombo", destination: "/catalog/bounce-slide-combo", permanent: true },
      { source: "/minibouncehouse", destination: "/catalog/mini-bounce-houses", permanent: true },
      { source: "/sets", destination: "/catalog/sets", permanent: true },
      { source: "/bouncehouses", destination: "/catalog/bounce-house", permanent: true },
      { source: "/softplay", destination: "/catalog/soft-play", permanent: true },
      // Exact legacy public paths with a matching current page.
      { source: "/bounceparty", destination: "/product/bounce-party", permanent: true },
      { source: "/allproducts", destination: "/catalog", permanent: true },
      { source: "/photozone", destination: "/customdecor", permanent: true },
      { source: "/minijumperwithslidesmallballpit", destination: "/product/mini-jumper-slide-small-ball-pit", permanent: true },
      { source: "/bubblebouncehouse", destination: "/product/bubble-bounce-house", permanent: true },
      { source: "/dreamslidecastlehalfsoftplay", destination: "/product/dream-slide-castle-half-soft-play", permanent: true },
      { source: "/princesscastlewithslide", destination: "/product/princess-castle-with-slide", permanent: true },
      { source: "/whitecastlethreeinone", destination: "/product/white-castle-3-in-1", permanent: true },
      { source: "/chateaublancbubblehouse", destination: "/product/chateau-blanc", permanent: true },
    ];
  },
}

module.exports = nextConfig
