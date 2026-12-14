import type { Page } from "@playwright/test";
import { expect, openProfilePage, test, type Peer } from "../support/fixtures";
import { pair } from "../support/paired";
import { choose } from "../support/select";

async function setPeerName(peer: Peer, name: string): Promise<void> {
  await openProfilePage(peer.page);
  await peer.page.getByTestId("account-nickname").fill(name);
  await expect(peer.page.getByTestId("account-nickname")).toHaveValue(name);
  await peer.page.goBack();
}

async function setFontPx(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.enable");
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: px } });
}

/** How many columns the Developer tools tabs sit in, and any word of a tab's name split over two lines. */
async function devTabs(page: Page): Promise<{ columns: number; broken: string[] }> {
  return page.evaluate(() => {
    const tabs = [...document.querySelectorAll<HTMLElement>("[role='tab'][data-testid^='pls-tab-']")];
    const broken: string[] = [];
    for (const tab of tabs) {
      const walker = document.createTreeWalker(tab, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const word of node.textContent!.matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(node, word.index!);
          range.setEnd(node, word.index! + word[0].length);
          const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
          if (lines.size > 1) broken.push(word[0]);
        }
      }
    }
    return { columns: new Set(tabs.map((t) => Math.round(t.getBoundingClientRect().left))).size, broken };
  });
}

/** "row" when You, the lock and the other party sit side by side, "column" when stacked in order, else "broken". */
async function partiesLayout(page: Page): Promise<"row" | "column" | "broken"> {
  return page.evaluate(() => {
    const [you, held, other] = ["you", "held", "other"].map((id) =>
      document
        .querySelector<HTMLElement>(`[data-testid='pls-protected-${id === "held" ? "held" : `party-${id}`}']`)!
        .getBoundingClientRect(),
    );
    const rtl = document.documentElement.dir === "rtl";
    const [first, last] = rtl ? [other, you] : [you, other];
    if (Math.abs(you.top - other.top) <= 2 && first.right <= held.left + 1 && held.right <= last.left + 1) return "row";
    if (you.bottom <= held.top + 1 && held.bottom <= other.top + 1) return "column";
    return "broken";
  });
}

test.describe("PLS Escrow Studio phone layout, Protected Payment default, and large text", () => {
  test(
    "keeps Close reachable and Protected Payment + Developer Studio scrollable on 320x568 at 16px and 32px text in LTR and Arabic RTL",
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
          await expect(page.getByTestId("pls-protected-payment")).toBeVisible();
          await expect(page.getByTestId("pls-studio-close")).toBeFocused();

          // Check geometry in default Protected Payment mode first
          const simpleGeom = await page.evaluate(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const closeBtn = document.querySelector<HTMLElement>("[data-testid='pls-studio-close']")!;
            const devBtn = document.querySelector<HTMLElement>("[data-testid='pls-studio-dev-toggle']")!;
            const cr = closeBtn.getBoundingClientRect();
            const dr = devBtn.getBoundingClientRect();
            return {
              vw,
              vh,
              docScrollW: document.documentElement.scrollWidth,
              closeTop: cr.top,
              closeBottom: cr.bottom,
              closeLeft: cr.left,
              closeRight: cr.right,
              closeHeight: cr.height,
              devHeight: dr.height,
            };
          });

          expect(simpleGeom.docScrollW, `${lang}@${fontPx}px simple no horizontal overflow`).toBeLessThanOrEqual(simpleGeom.vw + 1);
          expect(simpleGeom.closeTop, `${lang}@${fontPx}px simple Close clearing top`).toBeGreaterThanOrEqual(12);
          expect(simpleGeom.closeBottom, `${lang}@${fontPx}px simple Close on screen`).toBeLessThanOrEqual(simpleGeom.vh);
          expect(simpleGeom.closeLeft, `${lang}@${fontPx}px simple Close inside left`).toBeGreaterThanOrEqual(0);
          expect(simpleGeom.closeRight, `${lang}@${fontPx}px simple Close inside right`).toBeLessThanOrEqual(simpleGeom.vw + 1);
          expect(simpleGeom.closeHeight, `${lang}@${fontPx}px Close stays 44px on phone`).toBeCloseTo(44, 1);
          expect(simpleGeom.devHeight, `${lang}@${fontPx}px Dev toggle stays 44px on phone`).toBeCloseTo(44, 1);
          // 320px leaves the card too narrow for the three side by side: they stack, never half wrapped.
          expect(await partiesLayout(page), `${lang}@${fontPx}px parties stack in order`).toBe("column");
          await page.setViewportSize({ width: 412, height: 568 });
          expect(await partiesLayout(page), `${lang}@${fontPx}px parties at 412px`).toBe(fontPx === 16 ? "row" : "column");
          await page.setViewportSize({ width: 320, height: 568 });

          // Toggle Developer tools and verify Builder + Golden Vector geometry too
          await page.getByTestId("pls-studio-dev-toggle").click();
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
          expect(geom.closeTop, `${lang}@${fontPx}px Close stays inside top of screen`).toBeGreaterThanOrEqual(12);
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

  test(
    "Developer tools tabs keep each word of their names whole: 2 by 2 on a 375px phone, one column at 32px text, 4 across on a wide screen",
    { tag: ["@feature:apps.pls-escrow-studio", "@feature:app.mobile-layout"] },
    async ({ peer }) => {
      const { page } = await peer("Ana");
      for (const lang of ["en", "fr"] as const) {
        if (lang === "fr") {
          await page.goto("/#/settings/appearance");
          await choose(page.getByTestId("settings-language"), "fr");
          await expect(page.locator("html")).toHaveAttribute("lang", "fr");
        }
        for (const [width, fontPx, columns] of [[375, 16, 2], [375, 24, 2], [375, 32, 1], [1280, 16, 4], [1280, 32, 4]] as const) {
          await page.setViewportSize({ width, height: 812 });
          await setFontPx(page, fontPx);
          await page.goto("/#/apps");
          await page.getByTestId("studio-app-pls-escrow-open").click();
          await page.getByTestId("pls-studio-dev-toggle").click();
          await expect(page.getByTestId("pls-tab-builder")).toBeVisible();
          const tabs = await devTabs(page);
          expect(tabs.broken, `${lang} ${width}px@${fontPx}px words split between letters`).toEqual([]);
          expect(tabs.columns, `${lang} ${width}px@${fontPx}px columns`).toBe(columns);
          await page.getByTestId("pls-studio-close").click();
          await expect(page.getByTestId("pls-escrow-studio")).toBeHidden();
        }
      }
      await setFontPx(page, 16);
    },
  );

  test(
    "opens Protected Payment from a 1:1 chat + menu, auto-creates the group, and lands on ActiveEscrowBar",
    { tag: ["@feature:apps.pls-escrow-studio", "@feature:payments.escrow.protocol"] },
    async ({ peer }) => {
      const [ana, bob, carol] = await Promise.all([peer("Ana"), peer("Bob"), peer("Carol")]);
      await Promise.all([setPeerName(ana, "Ana"), setPeerName(bob, "Bob"), setPeerName(carol, "Carol")]);
      await pair(ana, carol);
      await pair(ana, bob);

      const { page } = ana;
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByTestId("composer-more")).toBeVisible();

      await page.getByTestId("composer-more").click();
      const escrowRow = page.getByTestId("composer-escrow");
      await expect(escrowRow).toBeVisible();
      await expect(escrowRow).toContainText("Protected Payment");
      await escrowRow.click();

      await expect(page.getByTestId("pls-protected-payment")).toBeVisible();
      await expect(page.getByTestId("pls-protected-seller-name")).toContainText("Bob");
      await expect(page.getByTestId("pls-protected-arb-pill")).toContainText("Carol");

      await page.getByTestId("pls-protected-description").fill("Delivery of icon pack");
      await page.getByTestId("pls-protected-submit").click();

      // The new group's request waits, studio open, until the recipient and the mediator accept its invitation.
      await expect(page.getByTestId("pls-protected-waiting")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("pls-escrow-studio")).toBeVisible();
      for (const invitee of [bob, carol]) {
        const row = invitee.page.getByTestId("group-row").filter({ hasText: "Delivery of icon pack" });
        await row.getByTestId("group-accept").click({ timeout: 60_000 });
        await expect(row.getByTestId("group-accept")).toHaveCount(0);
      }

      await expect(page.getByTestId("pls-escrow-studio")).toBeHidden({ timeout: 60_000 });
      await expect(page.getByTestId("group-chat")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("active-escrow-bar")).toHaveAttribute("data-state", "proposed", {
        timeout: 30_000,
      });
    },
  );
});
