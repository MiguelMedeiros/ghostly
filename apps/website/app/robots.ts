import type { MetadataRoute } from "next";

// The only robots.txt the app writes: a public/robots.txt beside it makes `next dev` answer 500 and hides this one in
// a build. On ghostly.tools, Cloudflare's managed robots.txt puts its own rules in front of these (a Content-Signal
// with ai-train=no, and Disallow for the AI crawlers on its list): kept on purpose, and not copied here because
// Cloudflare keeps the list. `npm run robots:edge` shows both parts (README, "robots.txt").
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: "*", allow: "/" },
      // Crawlers that fetch far more than they send.
      { userAgent: ["AhrefsBot", "SemrushBot"], allow: "/", crawlDelay: 10 },
    ],
    sitemap: "https://ghostly.tools/sitemap.xml",
  };
}
