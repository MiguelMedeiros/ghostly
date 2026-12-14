import {
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { useSettings } from "./SettingsContext";
import type { ColorTheme } from "../lib/settings";
import { loadSettings } from "../lib/settings";
import { applyWindowTheme } from "../lib/windowTheme";

/**
 * Puts the theme on the page at once. Its colors are variables, so every element with a color transition (a chat row, a
 * button: hundreds, thousands with a long chat list) faded from the old theme's, restyled every frame until it ended.
 * The new colors are taken with transitions off (index.css `data-theme-switch`), then they are back.
 */
export function switchTheme(scheme: "dark" | "light", colorTheme: ColorTheme, root: HTMLElement = document.documentElement): void {
  if (root.getAttribute("data-theme") === scheme && root.getAttribute("data-color-theme") === colorTheme) {
    root.style.colorScheme = scheme;
    return;
  }
  root.setAttribute("data-theme-switch", "");
  root.setAttribute("data-theme", scheme);
  root.setAttribute("data-color-theme", colorTheme);
  root.style.colorScheme = scheme;
  // Reading a computed style makes the browser take the new colors now, while nothing transitions.
  void getComputedStyle(root).color;
  root.removeAttribute("data-theme-switch");
}

/**
 * The browser's bar (the installed app's status bar) takes the header colour of the theme on the page. Here, not in
 * App: the lock screen and a standby device's screen show no App, and the theme still changes under them (System follows
 * the OS), while the bar kept what the boot guard wrote at load.
 */
export function syncThemeColor(root: HTMLElement = document.documentElement): void {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const color = getComputedStyle(root).getPropertyValue("--theme-panel-header").trim();
  if (color) meta.setAttribute("content", color);
}

/**
 * The profile's saved scheme and colour theme on the page, as the ThemeProvider puts them once React runs. An entry
 * point with no boot guard (Desktop, the extension's page) calls it before its waits: index.css's bare :root (Classic
 * dark) drew the page until then, on every start and every profile switch. Guarded for `matchMedia` as boot-guard.js's
 * `paintTheme` is, since `openProfile` and `followSettingsWhileWaiting` run before the app's own render check.
 */
export function paintSavedTheme(): void {
  const { colorScheme, colorTheme } = loadSettings();
  const systemScheme = typeof window === "undefined"
    ? "dark"
    : typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  switchTheme(colorScheme === "system" ? systemScheme : colorScheme, colorTheme);
  syncThemeColor();
}

function getSystemTheme(): "dark" | "light" {
  if (typeof window === "undefined") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const { settings } = useSettings();
  const [systemTheme, setSystemTheme] = useState<"dark" | "light">(
    getSystemTheme
  );

  useEffect(() => {
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? "dark" : "light");
    };
    mediaQuery.addEventListener("change", handler);
    return () => mediaQuery.removeEventListener("change", handler);
  }, []);

  const effectiveScheme =
    settings.colorScheme === "system" ? systemTheme : settings.colorScheme;

  // Desktop's title bar takes the app's Light or Dark, not the system's; System gives it back to the system.
  useEffect(() => applyWindowTheme(settings.colorScheme), [settings.colorScheme]);

  // Before the page is drawn, with what changed it (a swatch pressed): the switch is one style change.
  useLayoutEffect(() => {
    switchTheme(effectiveScheme, settings.colorTheme);
    syncThemeColor();
  }, [effectiveScheme, settings.colorTheme]);

  return <>{children}</>;
}
