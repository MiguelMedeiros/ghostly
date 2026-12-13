import { expect, test } from "../support/fixtures";

// On a phone the group's connection popover is a fixed overlay over the messages: a Tab past its end went on to the
// controls under it, the popover still open over them.
test(
  "on a phone, Tab out of a group's connection popover closes it, so the focus never lands under it",
  { tag: ["@feature:groups.connection", "@feature:app.mobile-layout"] },
  async ({ peer }) => {
    const ana = await peer("group-conn-tab-ana", { mobile: true, viewport: { width: 375, height: 812 }, offlineMainnet: true });
    const page = ana.page;
    await page.goto("/#/");
    await page.getByTestId("sidebar-new-more").click();
    await page.getByTestId("new-group").click();
    await page.getByTestId("new-group-name").fill("Tab crew");
    await page.getByTestId("new-group-create").click();
    await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
    await expect(page.getByTestId("group-name")).toHaveText("Tab crew");

    const trigger = page.getByTestId("group-connection-options");
    const popover = page.locator("[data-testid=group-connection] > [role=dialog]");
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(popover).toBeVisible();
    await expect(trigger).toBeFocused();

    // Each Tab from here: where the focus goes, and whether the popover is drawn over it there.
    for (let step = 0; step < 6; step++) {
      await page.keyboard.press("Tab");
      const where = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const panel = document.querySelector<HTMLElement>("[data-testid=group-connection] > [role=dialog]");
        if (!active || active === document.body) return { inside: false, covered: false, open: !!panel };
        const box = active.getBoundingClientRect();
        const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return { inside: !!panel?.contains(active), covered: !!panel && !panel.contains(active) && !!top && panel.contains(top), open: !!panel };
      });
      if (where.inside) continue;
      expect(where).toEqual({ inside: false, covered: false, open: false });
    }
  },
);
