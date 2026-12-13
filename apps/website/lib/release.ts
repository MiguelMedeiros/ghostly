/**
 * The release the site falls back to when it cannot ask GitHub for the latest
 * published one (lib/latestRelease.ts). `tools/scripts/bump-version.mjs` sets it, and
 * /latest.json answers with it.
 */
export const VERSION = "1.17.10";

/** The version an app screenshot's caption names ("Ghostly {n}"): that release without its patch, so it follows each bump. */
export const SHOTS_VERSION = VERSION.split(".").slice(0, 2).join(".");

const BASE = "https://github.com/MiguelMedeiros/ghostly/releases";

/** Every release, for the footer. */
export const RELEASES_URL = BASE;

/** One release's page. */
export const releaseUrl = (version: string) => `${BASE}/tag/v${version}`;

/** The installers' file names in a release, as the release workflow names them. */
export const assetNames = (version: string) => ({
  macArm: `Ghostly_${version}_aarch64.dmg`,
  macIntel: `Ghostly_${version}_x64.dmg`,
  windowsExe: `Ghostly_${version}_x64-setup.exe`,
  windowsMsi: `Ghostly_${version}_x64_en-US.msi`,
  linuxDeb: `Ghostly_${version}_amd64.deb`,
  linuxAppImage: `Ghostly_${version}_amd64.AppImage`,
  extensionZip: `ghostly-browser-extension-${version}.zip`,
  /** The native Android app, arm64, signed with the upload key: in every release since 1.6.0 (docs/ANDROID.md). */
  androidApk: `ghostly-${version}-android-arm64.apk`,
});

/**
 * The systems the site's structured data (app/layout.tsx) says the app runs on: one for each installer family in
 * assetNames, and the web app and browser extension as "Web" (scripts/operating-systems.test.mjs).
 */
export const OPERATING_SYSTEMS = "macOS, Windows, Linux, Android, Web";

/** Every download link of one release, plus the extension's Chrome Web Store page. */
export function downloads(version: string) {
  const names = assetNames(version);
  const asset = (key: keyof typeof names) => `${BASE}/download/v${version}/${names[key]}`;
  return {
    macArm: asset("macArm"),
    macIntel: asset("macIntel"),
    windowsExe: asset("windowsExe"),
    windowsMsi: asset("windowsMsi"),
    linuxDeb: asset("linuxDeb"),
    linuxAppImage: asset("linuxAppImage"),
    extensionZip: asset("extensionZip"),
    androidApk: asset("androidApk"),
    /** The browser extension, published on the Chrome Web Store (item nbedaagicniejlmfcncndfjcejaidbcf). */
    chromeStore: "https://chromewebstore.google.com/detail/ghostly/nbedaagicniejlmfcncndfjcejaidbcf",
  };
}

/** The site's page on installing the Android app, and its full address, which the desktop's QR code carries to a phone. */
export const ANDROID_PAGE = "/android";
export const ANDROID_PAGE_URL = `https://ghostly.tools${ANDROID_PAGE}`;

/**
 * The SHA-256 fingerprint of the certificate every release APK is signed with
 * (the upload key, docs/ANDROID.md). It is public: Android checks each update
 * against it, and a reader compares it with `apksigner verify --print-certs`.
 * Read from the 1.10.1 release APK's v2 signature block on 2026-11-08.
 */
export const ANDROID_CERT_SHA256 = "DE:9A:AB:A1:32:50:BC:4B:0D:22:0F:17:95:F2:32:FC:A1:52:31:B0:51:61:8F:A4:87:D4:C0:39:26:CE:09:50";

/** The oldest Android the app installs on: minSdkVersion 26 in apps/desktop/tauri.android.conf.json. */
export const ANDROID_MIN = "8.0";

export const DOWNLOADS = downloads(VERSION);

/** The installer a download strip should lead with. */
export type InstallerKey = "macArm" | "macIntel" | "windowsExe" | "linuxDeb" | "linuxAppImage" | "androidApk";

/** How a Linux userAgent or platform names an ARM machine: "Linux aarch64", "Linux armv7l", "CrOS aarch64". */
const LINUX_ARM = /\b(aarch64|arm(64|v\d\w*)?)\b/;

/**
 * An Android platform no arm64 code runs on: a 32-bit ARM kernel ("Linux armv7l"; a 32-bit browser on an arm64 phone
 * says armv8l). Not x86: an emulator (and the site's phone tests) reports its host's "Linux x86_64".
 */
const ANDROID_32_BIT_ARM = /\barmv[67]\w*\b/;

/**
 * Maps a browser's userAgent and platform strings to the installer most people
 * on that machine want. Pure, so it can be unit-tested and called during
 * hydration; `undefined` means "we cannot tell, show every platform".
 *
 * Apple silicon Macs report an Intel userAgent, so we only pick Intel when the
 * caller passes a hint (`navigator.platform` never reveals the architecture;
 * the WebGL renderer or `userAgentData` would). Without one, Apple silicon is
 * the default Mac since every Mac sold since 2020 is one.
 *
 * Safari on an iPad sends a Mac's userAgent and platform, so the caller passes
 * `navigator.maxTouchPoints`: a Mac reports 0, an iPad 5, and a tablet gets no pick.
 *
 * A release's Linux files are amd64 only (assetNames), so a Linux machine that
 * says it is ARM gets none: neither file runs there.
 *
 * An Android phone or tablet gets the release's APK (arm64, which nearly every
 * one is), unless its platform says it runs 32-bit ARM only or its userAgent
 * names a version older than `ANDROID_MIN` (Chrome's reduced one always says
 * "Android 10"); an iPhone or an iPad gets none.
 */
export function defaultInstaller(userAgent: string, platform = "", arch?: string, maxTouchPoints = 0): InstallerKey | undefined {
  const ua = userAgent.toLowerCase();
  const pf = platform.toLowerCase();
  if (/android/.test(ua)) {
    const major = Number(/android (\d+)/.exec(ua)?.[1]);
    if (ANDROID_32_BIT_ARM.test(pf) || major < Number(ANDROID_MIN.split(".")[0])) return undefined;
    return "androidApk";
  }
  if (/iphone|ipad|ipod/.test(ua)) return undefined;
  if (/windows/.test(ua) || pf.startsWith("win")) return "windowsExe";
  if (/macintosh|mac os x/.test(ua) || pf.startsWith("mac")) {
    if (maxTouchPoints > 1) return undefined;
    if (arch && /x86|intel|x64|amd64/i.test(arch)) return "macIntel";
    return "macArm";
  }
  if (/linux|x11|cros/.test(ua) || pf.startsWith("linux")) {
    if (LINUX_ARM.test(ua) || LINUX_ARM.test(pf)) return undefined;
    if (/ubuntu|debian|mint|pop!_os|elementary/.test(ua)) return "linuxDeb";
    return "linuxAppImage";
  }
  return undefined;
}

export type DownloadKey = keyof typeof DOWNLOADS;
/** The desktop installers: every download except the browser extension and the Android app. */
export type DesktopKey = Exclude<DownloadKey, "extensionZip" | "chromeStore" | "androidApk">;
export type PlatformId = "mac" | "windows" | "linux";

/** The three desktop platforms, each with its installers in the order a download panel lists them. */
export const PLATFORMS: { id: PlatformId; installers: { key: DesktopKey; ext: string }[] }[] = [
  {
    id: "mac",
    installers: [
      { key: "macArm", ext: ".dmg" },
      { key: "macIntel", ext: ".dmg" },
    ],
  },
  {
    id: "windows",
    installers: [
      { key: "windowsExe", ext: ".exe" },
      { key: "windowsMsi", ext: ".msi" },
    ],
  },
  {
    id: "linux",
    installers: [
      { key: "linuxDeb", ext: ".deb" },
      { key: "linuxAppImage", ext: ".AppImage" },
    ],
  },
];

/** The desktop platform an installer belongs to, so a panel can lead with the detected machine's card. */
export function platformOf(key: Exclude<InstallerKey, "androidApk">): PlatformId {
  if (key.startsWith("mac")) return "mac";
  if (key.startsWith("windows")) return "windows";
  return "linux";
}
