import type { Page } from "@playwright/test";
import { chat, expect, test, type Peer } from "../support/fixtures";
import { pair } from "../support/paired";
import { CHROMIUM_SANDBOX } from "../support/chromiumSandbox";

/**
 * The chat's own lines between the bubbles ("You joined the chat", "<name> joined the chat" and their time) stay
 * readable in every theme: their words at 4.5:1 (WCAG 1.4.3) against their pill, wherever the pill sits on the chat's
 * wallpaper, on its plain colour or on its pattern. bubble-contrast.spec.ts measures the bubbles; this, the lines.
 */

test.use({ launchOptions: { chromiumSandbox: CHROMIUM_SANDBOX } });

const SCHEMES = ["dark", "light"] as const;
const COLOR_THEMES = ["classic", "cyan", "purple", "monochrome"] as const;

/** The theme as Settings sets it (as bubble-contrast.spec.ts does), once its colour transitions have run. */
async function theme(page: Page, scheme: string, colorTheme: string) {
  await page.evaluate(async ([scheme, colorTheme]) => {
    document.documentElement.setAttribute("data-theme", scheme);
    document.documentElement.setAttribute("data-color-theme", colorTheme);
    document.documentElement.style.colorScheme = scheme;
    await new Promise(requestAnimationFrame);
    await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {})));
  }, [scheme, colorTheme]);
}

interface Reading { what: string; ratio: number }

/**
 * Every word in the chat's system lines against what is behind it: the backgrounds between the wallpaper and the
 * word, laid over the wallpaper's colour and over its pattern (read from the wallpaper's SVG); the lower of the two.
 */
function readings(page: Page): Promise<Reading[]> {
  return chat({ page } as Peer).evaluate((root) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    type RGBA = [number, number, number, number];
    const parse = (css: string): RGBA => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0,0,0,0)";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = (top: RGBA, below: RGBA): RGBA => [0, 1, 2].map((i) => top[i] * top[3] + below[i] * (1 - top[3])).concat(1) as RGBA;
    const luminance = ([r, g, b]: RGBA) => {
      const channel = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const ratio = (a: RGBA, b: RGBA) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const wallpaper = root.closest<HTMLElement>(".chat-wallpaper") ?? root.querySelector<HTMLElement>(".chat-wallpaper");
    if (!wallpaper) return [{ what: "no chat wallpaper", ratio: 0 }];
    const plain = parse(getComputedStyle(wallpaper).backgroundColor);
    const grounds: RGBA[] = [plain];
    const pattern = /fill='%23([0-9a-f]{6})' fill-opacity='([\d.]+)'/i.exec(decodeURIComponent(getComputedStyle(wallpaper).backgroundImage).replace(/#/g, "%23"));
    if (pattern) {
      const [r, g, b] = parse(`#${pattern[1]}`);
      grounds.push(over([r, g, b, Number(pattern[2])], plain));
    }
    const label = (el: Element) => `${el.closest("[data-testid]")?.getAttribute("data-testid") ?? "system line"} › ${el.tagName.toLowerCase()} "${(el.textContent ?? "").trim().slice(0, 32)}"`;
    const out: Reading[] = [];
    for (const row of root.querySelectorAll<HTMLElement>("[data-message-row][data-sender=system]")) {
      for (const el of row.querySelectorAll("*")) {
        if (el.getClientRects().length === 0 || getComputedStyle(el).visibility === "hidden") continue;
        if (![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && /[\p{L}\p{N}]/u.test(n.textContent ?? ""))) continue;
        const chain: Element[] = [];
        for (let at: Element | null = el; at && at !== wallpaper; at = at.parentElement) chain.unshift(at);
        const worst = Math.min(...grounds.map((ground) => {
          let bg = ground;
          for (const at of chain) {
            const own = parse(getComputedStyle(at).backgroundColor);
            if (own[3] > 0) bg = over(own, bg);
          }
          return ratio(over(parse(getComputedStyle(el).color), bg), bg);
        }));
        out.push({ what: label(el), ratio: Math.round(worst * 100) / 100 });
      }
    }
    return out;
  });
}

test("the chat's join lines and their time stay readable on their pill in every theme", { tag: ["@feature:app.theme.bubbles"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("lines-alice"), peer("lines-bob")]);
  await pair(alice, bob);
  // Each side has two: its own ("You joined the chat") and the contact's.
  for (const p of [alice, bob]) await expect(chat(p).getByTestId("join-line")).toHaveCount(2, { timeout: 30_000 });

  const failures: string[] = [];
  for (const colorTheme of COLOR_THEMES) {
    for (const scheme of SCHEMES) {
      for (const p of [alice, bob]) {
        await theme(p.page, scheme, colorTheme);
        const measured = await readings(p.page);
        // Nothing passes by being left out: both join lines' words and their times were measured.
        expect(measured.filter((r) => r.what.startsWith("join-line ›")).length, `${colorTheme} ${scheme}: join lines measured`).toBeGreaterThanOrEqual(4);
        for (const r of measured) if (r.ratio < 4.5) failures.push(`${colorTheme} ${scheme} (${p.name}) ${r.what}: ${r.ratio}:1 < 4.5:1`);
      }
    }
  }
  expect(failures, failures.join("\n")).toEqual([]);
});
