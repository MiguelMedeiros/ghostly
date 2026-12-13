import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// covers: app.theme, profiles.switch

/*
 * Desktop's page (apps/ui/index.html) has no boot guard. Its first frames came as soon as index.css loaded, while the
 * bundle was still fetched and compiled: the bare :root (Classic dark) filled the window for 0.2 to 0.9 s of every
 * start and every profile switch (a reload) before main.tsx's openProfile() put the saved theme on <html> (a Linux
 * Desktop build filmed at 60 fps, Light + Purple saved). A plain script in <head>, public/paint-theme.js, paints it
 * before the stylesheet: run here as the page runs it, and held to what openProfile() paints once the module runs.
 */

const REPO = join(import.meta.dirname, "..", "..", "..", "..", "..");
const SOURCE = readFileSync(join(REPO, "apps/ui/public/paint-theme.js"), "utf8");
const PAGE = readFileSync(join(REPO, "apps/ui/index.html"), "utf8");
const html = document.documentElement;
const WORK = "workaaaaaa";
const STAGED = "stageaaaaa";

type Painted = [string | null, string | null, string];
const painted = (): Painted => [html.getAttribute("data-theme"), html.getAttribute("data-color-theme"), html.style.colorScheme];
function clean(): void {
  html.removeAttribute("data-theme");
  html.removeAttribute("data-color-theme");
  html.style.colorScheme = "";
}

/** What the head script paints, as the page runs it: a classic script, nothing of the app loaded. */
function headScript(): Painted {
  clean();
  new Function(SOURCE)();
  return painted();
}

/** What the module paints before its first wait (main.tsx's openProfile), on a page started afresh. */
async function module(): Promise<Painted> {
  clean();
  vi.resetModules();
  const { openProfile } = await import("../../lib/profileStart");
  void openProfile(() => new Promise(() => {}));
  return painted();
}

const registry = (active: string, profiles: object[]) => localStorage.setItem("ghostly_profiles", JSON.stringify({ version: 2, active, profiles }));
const settings = (key: string, value: object | string) => localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
const personalAndWork = (active: string, work: object = {}) => registry(active, [{ id: "", name: "Personal", createdAt: 0 }, { id: WORK, name: "Work", createdAt: 1, ...work }]);
const deviceDark = (dark: boolean) => vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: dark && query.includes("dark"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  deviceDark(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  clean();
});

describe("the saved theme before the first frame (Desktop)", () => {
  it("is a plain script file in <head>, ahead of every stylesheet and of the app's module", () => {
    const head = PAGE.slice(0, PAGE.indexOf("</head>"));
    const at = head.indexOf('<script src="/paint-theme.js"></script>');
    expect(at, "apps/ui/index.html loads /paint-theme.js in <head>").toBeGreaterThan(-1);
    // script-src 'self' (tauri.conf.json): a file, never an inline script.
    expect(/<script>(?!<\/script>)/.test(PAGE)).toBe(false);
    for (const later of ['rel="stylesheet"', 'type="module"']) {
      const other = PAGE.indexOf(later);
      if (other !== -1) expect(other, `${later} after the theme`).toBeGreaterThan(at);
    }
  });

  it("puts Light and Purple on <html> when the profile saved them", () => {
    settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "purple" });
    expect(headScript()).toEqual(["light", "purple", "light"]);
  });

  // Every case the module can meet: the script must paint what openProfile() paints right after, or the first frames
  // would swap one wrong theme for another.
  const cases: [string, () => void][] = [
    ["nothing saved", () => {}],
    ["the default profile's choice", () => settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "purple" })],
    ["an old settings entry with only `theme`", () => settings("ghostly_app_settings", { theme: "light", colorTheme: "classic" })],
    ["System on a light device", () => { deviceDark(false); settings("ghostly_app_settings", { colorScheme: "system", colorTheme: "monochrome" }); }],
    ["System on a dark device", () => settings("ghostly_app_settings", { colorScheme: "system", colorTheme: "cyan" })],
    ["settings that do not parse", () => settings("ghostly_app_settings", "{not json")],
    ["the profile last chosen", () => {
      personalAndWork(WORK);
      settings("ghostly_app_settings", { colorScheme: "dark", colorTheme: "classic" });
      settings(`ghostly_${WORK}_app_settings`, { colorScheme: "light", colorTheme: "purple" });
    }],
    ["the profile this tab ran before its reload (a profile switch)", () => {
      personalAndWork("");
      sessionStorage.setItem("ghostly_profiles_tab", WORK);
      settings("ghostly_app_settings", { colorScheme: "dark", colorTheme: "classic" });
      settings(`ghostly_${WORK}_app_settings`, { colorScheme: "light", colorTheme: "monochrome" });
    }],
    ["a tab's profile that was removed since", () => {
      personalAndWork("");
      sessionStorage.setItem("ghostly_profiles_tab", "goneaaaaaa");
      settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "cyan" });
    }],
    ["a chosen profile the registry does not list", () => {
      registry("goneaaaaaa", [{ id: "", name: "Personal", createdAt: 0 }]);
      settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "classic" });
      settings("ghostly_goneaaaaaa_app_settings", { colorScheme: "dark", colorTheme: "purple" });
    }],
    ["a profile a handoff points at another space", () => {
      personalAndWork(WORK, { space: STAGED });
      settings(`ghostly_${WORK}_app_settings`, { colorScheme: "dark", colorTheme: "classic" });
      settings(`ghostly_${STAGED}_app_settings`, { colorScheme: "light", colorTheme: "purple" });
    }],
    ["a tab on the default profile that the registry leaves out", () => {
      registry(WORK, [{ id: WORK, name: "Work", createdAt: 1 }]);
      sessionStorage.setItem("ghostly_profiles_tab", "");
      settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "classic" });
      settings(`ghostly_${WORK}_app_settings`, { colorScheme: "dark", colorTheme: "purple" });
    }],
    ["a chosen profile whose entry has no name", () => {
      registry(WORK, [{ id: "", name: "Personal", createdAt: 0 }, { id: WORK, createdAt: 1 }]);
      settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "cyan" });
      settings(`ghostly_${WORK}_app_settings`, { colorScheme: "dark", colorTheme: "purple" });
    }],
    ["a chosen profile whose id is not one the app makes", () => {
      registry("Work", [{ id: "", name: "Personal", createdAt: 0 }, { id: "Work", name: "Work", createdAt: 1 }]);
      settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "monochrome" });
      settings("ghostly_Work_app_settings", { colorScheme: "dark", colorTheme: "purple" });
    }],
    ["System where the page has no matchMedia", () => {
      vi.restoreAllMocks();
      vi.stubGlobal("matchMedia", undefined);
      settings("ghostly_app_settings", { colorScheme: "system", colorTheme: "purple" });
    }],
    ["a registry that does not parse", () => {
      localStorage.setItem("ghostly_profiles", "[");
      settings("ghostly_app_settings", { colorScheme: "light", colorTheme: "monochrome" });
    }],
  ];
  it.each(cases)("paints what the app paints once it runs: %s", async (_name, arrange) => {
    arrange();
    const first = headScript();
    expect(first[0], "a scheme is painted").not.toBeNull();
    expect(first).toEqual(await module());
  });

  it("paints the app's defaults when storage cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("denied", "SecurityError"); });
    expect(headScript()).toEqual(["dark", "cyan", "dark"]);
  });
});
