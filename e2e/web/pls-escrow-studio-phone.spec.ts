import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { choose } from "../support/select";

async function setFontPx(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.enable");
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: px } });
}

test.describe("PLS Escrow Studio phone layout and large text", () => {
  test(
    "keeps Close on screen and the Studio body scrollable on a 320x568 phone at 16px and 32px text in LTR and Arabic RTL",
    { tag: ["@feature:apps.pls-escrow-studio", "@feature:app.mobile-layout"] },
    async ({ peer }) => {
      const ana = await peer("Ana");
      const { page } = ana;

      for (const lang of ["en", "ar"] as const) {
        if (lang === "ar") {
          await page.goto("/#/settings/appearance");
          await choose(page.getByTestId("settings-language"), "ar");
          await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
        }

        await page.setViewportSize({ width: 320, height: 568 });
        for (const fontPx of [16, 32] as const) {
          await setFontPx(page, fontPx);
          await page.goto("/#/apps");
          await expect(page.getByTestId("studio-app-pls-escrow-open")).toBeVisible();
          await page.getByTestId("studio-app-pls-escrow-open").focus();
          await page.keyboard.press("Enter");

          await expect(page.getByTestId("pls-escrow-studio")).toBeVisible();
          await expect(page.getByTestId("pls-tab-builder")).toBeFocused();

          // Load golden vector so the Builder panel scrolls down to a button deep in the body.
          await page.getByTestId("pls-load-golden").click();
          await expect(page.getByTestId("pls-derived-address")).toBeVisible();

          const geom = await page.evaluate(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const dlg = document.querySelector<HTMLElement>("[role='dialog']")!;
            const hdr = document.querySelector<HTMLElement>("[data-testid='pls-escrow-studio'] > header")!;
            const closeBtn = document.querySelector<HTMLElement>("[data-testid='pls-studio-close']")!;
            const scroller = document.querySelector<HTMLElement>("[data-testid='pls-studio-body']")!;
            const cr = closeBtn.getBoundingClientRect();
            const hr = hdr.getBoundingClientRect();
            const sr = scroller.getBoundingClientRect();
            return {
              vw,
              vh,
              docScrollW: document.documentElement.scrollWidth,
              dlgScrollTop: dlg.scrollTop,
              headerHeight: hr.height,
              scrollerHeight: sr.height,
              closeTop: cr.top,
              closeBottom: cr.bottom,
              closeLeft: cr.left,
              closeRight: cr.right,
            };
          });

          expect(geom.docScrollW, `${lang}@${fontPx}px no horizontal overflow`).toBeLessThanOrEqual(geom.vw + 1);
          expect(geom.dlgScrollTop, `${lang}@${fontPx}px dialog wrapper never scrolls off-screen`).toBe(0);
          expect(geom.headerHeight, `${lang}@${fontPx}px header stays compact`).toBeLessThan(260);
          expect(geom.scrollerHeight, `${lang}@${fontPx}px body retains usable height`).toBeGreaterThanOrEqual(220);
          expect(geom.closeTop, `${lang}@${fontPx}px Close stays inside top of screen`).toBeGreaterThanOrEqual(0);
          expect(geom.closeBottom, `${lang}@${fontPx}px Close stays visible on screen`).toBeLessThanOrEqual(geom.vh);
          expect(geom.closeLeft, `${lang}@${fontPx}px Close stays inside left edge`).toBeGreaterThanOrEqual(0);
          expect(geom.closeRight, `${lang}@${fontPx}px Close stays inside right edge`).toBeLessThanOrEqual(geom.vw + 1);

          await page.getByTestId("pls-studio-close").click();
          await expect(page.getByTestId("pls-escrow-studio")).toBeHidden();
        }
      }

      await setFontPx(page, 16);
    },
  );
});
