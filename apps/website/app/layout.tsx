import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Inter } from "next/font/google";
import "./globals.css";
import "./site.css";
import { OG_IMAGE, X_HANDLE } from "@/lib/pageMeta";
import { JoinLanding } from "@/components/site/JoinLanding";
import { OPERATING_SYSTEMS } from "@/lib/release";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

const jetbrains = JetBrains_Mono({
  variable: "--font-jetbrains",
  subsets: ["latin"],
});

const siteConfig = {
  name: "Ghostly",
  title: "Ghostly: Find each other. Talk peer to peer.",
  description:
    "Meet the people you choose through a private invitation, then chat, send files and sats, peer to peer. No account to create. Free and open source.",
  url: "https://ghostly.tools",
  keywords: [
    "encrypted chat",
    "peer-to-peer",
    "DHT",
    "pkarr",
    "mainline DHT",
    "WebRTC",
    "Iroh",
    "HyperDHT",
    "Cashu wallet",
    "localhost sharing",
    "peer-to-peer file transfer",
    "open protocol",
    "WISP",
  ],
};

export const viewport: Viewport = {
  themeColor: "#060a10",
  width: "device-width",
  initialScale: 1,
};

export const metadata: Metadata = {
  metadataBase: new URL(siteConfig.url),
  title: {
    default: siteConfig.title,
    template: `%s | ${siteConfig.name}`,
  },
  description: siteConfig.description,
  keywords: siteConfig.keywords,
  authors: [{ name: "Miguel Medeiros" }],
  creator: "Miguel Medeiros",
  publisher: "Miguel Medeiros",
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
    apple: "/apple-touch-icon.png",
  },
  manifest: "/site.webmanifest",
  openGraph: {
    type: "website",
    locale: "en_US",
    url: siteConfig.url,
    siteName: siteConfig.name,
    title: siteConfig.title,
    description: siteConfig.description,
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: siteConfig.title,
    description: siteConfig.description,
    images: [OG_IMAGE.url],
    site: X_HANDLE,
    creator: X_HANDLE,
  },
  category: "technology",
};

// Only what the public release (see lib/release.ts) does today.
const jsonLd = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: siteConfig.name,
  description: siteConfig.description,
  url: siteConfig.url,
  applicationCategory: "CommunicationApplication",
  operatingSystem: OPERATING_SYSTEMS,
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
  author: {
    "@type": "Person",
    name: "Miguel Medeiros",
    url: "https://miguelmedeiros.dev",
  },
  featureList: [
    "Private one-to-one chat started from an invitation",
    "No account needed",
    "Peer-to-peer file transfers up to 100 MiB",
    "Voice, video and screen sharing over WebRTC",
    "Cashu ecash wallet with Lightning payments through the mint",
    "Sharing a local web app from the desktop app or browser extension",
    "Command-line text messaging for scripts and bots",
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark" data-scroll-behavior="smooth" suppressHydrationWarning>
      <head>
        {/* Both head scripts are plain inline scripts, run by the browser while it reads the head: next/script's
            beforeInteractive is only queued (self.__next_s) until the JS chunks arrive, so on a slow connection the
            page painted its no-script layout first and re-formed under a reader who had started scrolling
            (e2e/js-flag-slow.spec.ts). */}
        {/* Scenes only hold the screen when scripts run; without them every step reads in order. Narrow windows and touch devices read them as cards (data-orient, data-touch, stage.tsx useCards).
            The page scrolls smoothly (site.css, html.landed) only from the reader's first touch, click, key or wheel. */}
        <script
          id="js-flag"
          dangerouslySetInnerHTML={{ __html: "var d=document.documentElement;d.classList.add('js');try{var u=['wheel','touchstart','pointerdown','keydown'],k=function(){d.classList.add('landed');u.forEach(function(t){removeEventListener(t,k,true)})};u.forEach(function(t){addEventListener(t,k,{capture:true,passive:true})})}catch(e){}try{var q=function(m,f){var l=matchMedia(m);f(l.matches);l.addEventListener('change',function(e){f(e.matches)})};q('(prefers-reduced-motion: reduce)',function(v){d.classList.toggle('calm',v)});q('(max-width: 860px)',function(v){if(v)d.dataset.orient='portrait';else delete d.dataset.orient});q('(pointer: coarse)',function(v){if(v)d.dataset.touch='';else delete d.dataset.touch})}catch(e){}" }}
        />
        {/* An invite link (ghostly.tools/#ghostly1…, WISP 801): its code leaves the address before any other
            script runs (and, pasted later, before any other history listener), so it is never in a referrer or
            the history. components/site/JoinLanding.tsx reads it. The site loads no analytics and sets no
            cookies (e2e/launch-checklist.spec.ts). */}
        <script
          id="invite-intake"
          dangerouslySetInnerHTML={{ __html: "try{var t=function(){var h=location.hash;if(!/^#ghostly1/i.test(h))return;var v=h.slice(1);try{v=decodeURIComponent(v)}catch(e){}window.__ghostlyInvite=v;history.replaceState(history.state,'',location.pathname+location.search);dispatchEvent(new Event('ghostly-invite'))};t();addEventListener('popstate',t);addEventListener('hashchange',t)}catch(e){}" }}
        />
        {/* For AI readers: what Ghostly is and how a connected agent stays safe (scripts/llms.mjs, llmstxt.org). */}
        <link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt" />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
      </head>
      <body
        className={`${inter.variable} ${jetbrains.variable} antialiased bg-[#060a10] text-gray-100`}
      >
        {children}
        {/* Here, not in Shell: the intake above takes the code on every page (the legal pages, a 404), so every page shows it. */}
        <JoinLanding />
      </body>
    </html>
  );
}
