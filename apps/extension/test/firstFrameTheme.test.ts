// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// covers: extension.engine, profiles.switch

/**
 * Chromium paints the extension's page as soon as its stylesheets are in, long before the module bundle runs (0.4-1.9 s
 * on a tab opened or reloaded by a profile switch): the profile's scheme and colour theme have to be on <html> by then,
 * or index.css's bare :root (Classic dark) draws those frames. A plain script in the page's head puts them there, as the
 * web app's boot guard does (apps/web/public/boot-guard.js).
 */
const APP = join(import.meta.dirname, "..");
const PAGE = new DOMParser().parseFromString(readFileSync(join(APP, "app.html"), "utf8"), "text/html");
const html = document.documentElement;

function open({ saved = {} as Record<string, string | undefined>, osDark = false } = {}) {
  for (const [key, value] of Object.entries(saved)) if (value !== undefined) localStorage.setItem(key, value);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-color-scheme: dark)" && osDark }));
  new Function(readFileSync(join(APP, "public", "theme.js"), "utf8"))();
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  html.removeAttribute("data-theme");
  html.removeAttribute("data-color-theme");
  html.style.colorScheme = "";
});

describe("the extension page's theme from its first frame", () => {
  it("is set by a plain script in the head, before the stylesheets and the bundle", () => {
    const head = [...PAGE.head.children];
    const theme = head.findIndex((node) => node.tagName === "SCRIPT" && node.getAttribute("src") === "/theme.js");
    expect(theme).toBeGreaterThanOrEqual(0);
    // Not a module and not deferred: it runs as the parser reaches it, before anything is painted.
    expect(head[theme]!.hasAttribute("type")).toBe(false);
    expect(head[theme]!.hasAttribute("defer")).toBe(false);
    expect(head[theme]!.hasAttribute("async")).toBe(false);
    const later = head.slice(theme + 1);
    expect(head.slice(0, theme).some((node) => node.tagName === "LINK" && node.getAttribute("rel") === "stylesheet")).toBe(false);
    expect(later.some((node) => node.tagName === "SCRIPT" && node.getAttribute("type") === "module")
      || [...PAGE.body.children].some((node) => node.tagName === "SCRIPT" && node.getAttribute("type") === "module")).toBe(true);
  });

  it("puts the saved scheme and colour theme on <html>", () => {
    open({ saved: { ghostly_app_settings: JSON.stringify({ colorScheme: "light", colorTheme: "purple" }) } });
    expect(html.getAttribute("data-theme")).toBe("light");
    expect(html.getAttribute("data-color-theme")).toBe("purple");
    expect(html.style.colorScheme).toBe("light");
  });

  it("follows the system's scheme for System, and an old profile's `theme`", () => {
    open({ saved: { ghostly_app_settings: JSON.stringify({ colorScheme: "system", colorTheme: "classic" }) } });
    expect(html.getAttribute("data-theme")).toBe("light");
    open({ saved: { ghostly_app_settings: JSON.stringify({ colorScheme: "system", colorTheme: "classic" }) }, osDark: true });
    expect(html.getAttribute("data-theme")).toBe("dark");
    expect(html.getAttribute("data-color-theme")).toBe("classic");
    open({ saved: { ghostly_app_settings: JSON.stringify({ theme: "light" }) } });
    expect(html.getAttribute("data-theme")).toBe("light");
    expect(html.getAttribute("data-color-theme")).toBe("cyan");
  });

  it("gives a new profile, or settings it cannot read, the app's defaults: dark and cyan", () => {
    open();
    expect(html.getAttribute("data-theme")).toBe("dark");
    expect(html.getAttribute("data-color-theme")).toBe("cyan");
    open({ saved: { ghostly_app_settings: "{not json" } });
    expect(html.getAttribute("data-theme")).toBe("dark");
    open({ saved: { ghostly_app_settings: JSON.stringify({ colorScheme: "sepia", colorTheme: "orange" }) } });
    expect(html.getAttribute("data-theme")).toBe("dark");
    expect(html.getAttribute("data-color-theme")).toBe("cyan");
  });

  it("reads the settings of the profile in use, and of the space a handoff moved it to", () => {
    const light = JSON.stringify({ colorScheme: "light", colorTheme: "monochrome" });
    const registry = (active: string, space?: string) => JSON.stringify({ version: 1, active, profiles: [{ id: "", name: "Personal" }, { id: "abcdefghij", name: "Work", space }] });
    open({ saved: { ghostly_profiles: registry("abcdefghij"), ghostly_app_settings: JSON.stringify({ colorScheme: "dark", colorTheme: "classic" }), ghostly_abcdefghij_app_settings: light } });
    expect(html.getAttribute("data-theme")).toBe("light");
    expect(html.getAttribute("data-color-theme")).toBe("monochrome");
    localStorage.clear();
    open({ saved: { ghostly_profiles: registry("abcdefghij", "moved-1"), "ghostly_moved-1_app_settings": light } });
    expect(html.getAttribute("data-color-theme")).toBe("monochrome");
    // The default profile moved by a handoff too.
    localStorage.clear();
    open({ saved: {
      ghostly_profiles: JSON.stringify({ version: 1, active: "", profiles: [{ id: "", name: "Personal", space: "moved-0" }] }),
      "ghostly_moved-0_app_settings": JSON.stringify({ colorScheme: "light", colorTheme: "purple" }),
    } });
    expect(html.getAttribute("data-color-theme")).toBe("purple");
    // A choice the registry does not list is the default profile, as the page reads it.
    localStorage.clear();
    open({ saved: { ghostly_profiles: registry("zzzzzzzzzz"), ghostly_app_settings: JSON.stringify({ colorScheme: "light", colorTheme: "classic" }) } });
    expect(html.getAttribute("data-color-theme")).toBe("classic");
  });

  it("reads the profile the registry chose, not a tab's own (the extension runs one profile in every tab)", () => {
    sessionStorage.setItem("ghostly_profiles_tab", "");
    try {
      open({ saved: {
        ghostly_profiles: JSON.stringify({ version: 2, active: "abcdefghij", profiles: [{ id: "", name: "Personal" }, { id: "abcdefghij", name: "Work" }] }),
        ghostly_app_settings: JSON.stringify({ colorScheme: "light", colorTheme: "purple" }),
        ghostly_abcdefghij_app_settings: JSON.stringify({ colorScheme: "dark", colorTheme: "classic" }),
      } });
      expect(html.getAttribute("data-color-theme")).toBe("classic");
    } finally {
      sessionStorage.clear();
    }
  });
});
