import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Root } from "../../Root";
import { ProfileSwitchSplash } from "../../components/ProfileSwitchSplash";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { announceSwitch, createProfile } from "../../lib/profiles";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: profiles.switch

/**
 * A profile switch reloads the extension's page. The old page shows "Opening <name>…" until it goes; the new one showed
 * a blank page until its bundle had run and React had drawn (0.5-2 s). Its page now draws the same badge and words from
 * its first frame, with a plain script that runs as the page is read, and React's first render takes over from it.
 */

const EXTENSION = join(import.meta.dirname, "..", "..", "..", "..", "extension");

/** The extension's page as the browser reads it: its markup, then each plain script before the bundle's module runs. */
function readExtensionPage(): HTMLElement {
  const page = new DOMParser().parseFromString(readFileSync(join(EXTENSION, "app.html"), "utf8"), "text/html");
  const scripts = [...page.body.querySelectorAll("script")];
  scripts.forEach((script) => script.remove());
  document.getElementById("root")?.remove();
  document.body.insertAdjacentHTML("beforeend", page.body.innerHTML);
  for (const script of scripts) {
    if (script.type === "module") break;
    new Function(readFileSync(join(EXTENSION, "public", script.getAttribute("src")!), "utf8"))();
  }
  return document.getElementById("root")!;
}

const kept = (more: Record<string, unknown> = {}) =>
  sessionStorage.setItem("ghostly_switching", JSON.stringify({ id: "work000000", name: "Work", color: "#a78bfa", at: Date.now(), ...more }));

beforeEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: true };
});
afterEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: false };
  document.getElementById("root")?.remove();
  localStorage.clear(); sessionStorage.clear();
});

describe("the extension's page after a profile switch", () => {
  it("shows the badge and the old page's words from its first frame, before the bundle has run", () => {
    kept({ words: "جارٍ فتح ⁨Work⁩…", lang: "ar", dir: "rtl" });
    const root = readExtensionPage();
    const splash = root.querySelector<HTMLElement>("[data-testid=profile-switch-splash]");
    expect(splash).not.toBeNull();
    expect(splash).toHaveAttribute("role", "status");
    const words = splash!.querySelector("p")!;
    expect(words).toHaveTextContent("جارٍ فتح ⁨Work⁩…");
    expect(words).toHaveAttribute("lang", "ar");
    expect(words).toHaveAttribute("dir", "rtl");
    expect(splash).toHaveTextContent(/^W/);
  });

  it("shows the name alone where the old page kept no words, and nothing for a switch from long ago or none", () => {
    kept();
    expect(readExtensionPage().querySelector("[data-testid=profile-switch-splash] p")).toHaveTextContent(/^Work$/);
    kept({ at: Date.now() - 20_000 });
    expect(readExtensionPage().childElementCount).toBe(0);
    sessionStorage.clear();
    expect(readExtensionPage().childElementCount).toBe(0);
  });

  it("is replaced by the app's own overlay on React's first render: one overlay on the page", async () => {
    kept({ words: "Opening ⁨Work⁩…", lang: "en", dir: "ltr" });
    const root = readExtensionPage();
    render(<Root />, { container: root });
    const splashes = await screen.findAllByTestId("profile-switch-splash");
    expect(splashes).toHaveLength(1);
    expect(splashes[0]).not.toHaveAttribute("data-first-frame");
    expect(splashes[0]).toHaveTextContent("Opening ⁨Work⁩…");
  }, 20_000);
});

describe("the page a switch leaves", () => {
  it("keeps its overlay's words, in its language, for the page that loads next", () => {
    const work = createProfile("Work");
    renderApp(<LockScreenProvider><ProfileSwitchSplash /></LockScreenProvider>, { language: "ar" });
    act(() => announceSwitch(work.id));
    expect(JSON.parse(sessionStorage.getItem("ghostly_switching")!)).toMatchObject({ id: work.id, words: "جارٍ فتح ⁨Work⁩…", lang: "ar", dir: "rtl" });
  });

  it("keeps them for a switch another tab made too, said as such", () => {
    const work = createProfile("Work");
    renderApp(<LockScreenProvider><ProfileSwitchSplash /></LockScreenProvider>);
    act(() => announceSwitch(work.id, { elsewhere: true }));
    expect(JSON.parse(sessionStorage.getItem("ghostly_switching")!)).toMatchObject({ words: "Another Ghostly tab opened ⁨Work⁩…", lang: "en", dir: "ltr" });
  });

  it("says the built-in profile's name as its overlay does, in its language", () => {
    renderApp(<LockScreenProvider><ProfileSwitchSplash /></LockScreenProvider>, { language: "pt" });
    act(() => announceSwitch(""));
    expect(screen.getByTestId("profile-switch-splash")).toHaveTextContent("Abrindo ⁨Pessoal⁩…");
    expect(JSON.parse(sessionStorage.getItem("ghostly_switching")!)).toMatchObject({ name: "Personal", builtIn: true, words: "Abrindo ⁨Pessoal⁩…", lang: "pt" });
  });
});
