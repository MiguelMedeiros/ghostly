import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { smallTargets } from "../support/touchTargets";

/*
 * A phone on its side, its camera cutout at one end and its home bar under: a group's Share dialog and its members
 * dialog are `<dialog>`s in the top layer, so the page's own safe-area padding (#root) does not reach them. They were
 * 90-92% of the screen's height and its width less 2rem, which put their top past the status bar, their bottom on the
 * home bar and their end under the cutout. And at 768 px wide or more (844 × 390) their buttons, and the group header's
 * members line and ⋮, kept the mouse's sizes, the phone's 44 px being for a screen under 768 px only.
 */
const SIDE = { top: 24, bottom: 21, left: 47, right: 62 };

async function setSafeArea(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: SIDE });
  await expect.poll(() => page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.padding = "env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
    const s = getComputedStyle(probe);
    const out = `${s.paddingTop},${s.paddingRight},${s.paddingBottom},${s.paddingLeft}`;
    probe.remove();
    return out;
  })).toBe(`${SIDE.top}px,${SIDE.right}px,${SIDE.bottom}px,${SIDE.left}px`);
}

/** Where `dialog` reaches past the screen's safe area: nothing when it stays inside. */
async function pastSafeArea(dialog: Locator): Promise<string[]> {
  await expect(dialog).toBeVisible();
  return dialog.evaluate(async (el, side) => {
    await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {})));
    const box = el.getBoundingClientRect(), width = window.innerWidth, height = window.innerHeight;
    const out: string[] = [];
    if (box.top < side.top - 0.5) out.push(`top ${box.top.toFixed(1)} < ${side.top}`);
    if (box.bottom > height - side.bottom + 0.5) out.push(`bottom ${box.bottom.toFixed(1)} > ${height - side.bottom}`);
    if (box.left < side.left - 0.5) out.push(`left ${box.left.toFixed(1)} < ${side.left}`);
    if (box.right > width - side.right + 0.5) out.push(`right ${box.right.toFixed(1)} > ${width - side.right}`);
    return out;
  }, SIDE);
}

/** The dialog's controls under 44 px, each scrolled to the dialog's middle first: its edge cuts one it holds half out. */
async function smallInDialog(page: Page, dialog: Locator, screen: string): Promise<string[]> {
  const controls = dialog.locator("button, a[href], [role=button], label[data-testid]");
  const out: string[] = [];
  for (let i = 0; i < await controls.count(); i++) {
    const control = controls.nth(i);
    if (!await control.isVisible()) continue;
    await control.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
    for (const target of await smallTargets(page, 44, "[data-measured]")) out.push(`${screen}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
    await control.evaluate((el) => el.removeAttribute("data-measured"));
  }
  return out;
}

test("on a phone on its side a group's Share and members dialogs keep inside the safe area, with 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:groups.link.share", "@feature:groups.edit"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const { page } = await peer("group-side", { mobile: true, viewport: { width: 844, height: 390 } });
  await setSafeArea(page);
  const small: string[] = [];

  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Clube do livro");
  await page.getByTestId("new-group-create").click();
  const share = page.getByTestId("group-share-dialog");
  expect.soft(await pastSafeArea(share), "Share dialog 844×390").toEqual([]);
  small.push(...await smallInDialog(page, share, "Share dialog"));
  await page.screenshot({ path: testInfo.outputPath("share-844.png") });
  await share.getByTestId("group-share-done").click();
  await expect(page.getByTestId("group-chat")).toHaveAttribute("data-status", "active");

  // The call button beside them too (a group with no call node calls directly, WISP 603): it kept the mouse's 36 px.
  await expect(page.getByTestId("p2p-group-call-join")).toBeVisible();
  for (const target of await smallTargets(page, 44, "[data-testid=group-members], [data-testid=group-options], [data-testid=p2p-group-call-join]")) small.push(`group header: ${target.name} ${target.width}×${target.height} (${target.stops})`);

  for (const screen of [{ width: 844, height: 390 }, { width: 568, height: 320 }]) {
    const at = `${screen.width}×${screen.height}`;
    await page.setViewportSize(screen);
    await setSafeArea(page);
    await page.getByTestId("group-members").click();
    const members = page.getByTestId("group-members-dialog");
    expect.soft(await pastSafeArea(members), `members dialog ${at}`).toEqual([]);
    small.push(...await smallInDialog(page, members, `members dialog ${at}`));
    await page.screenshot({ path: testInfo.outputPath(`members-${screen.width}.png`) });
    await members.getByTestId("group-rename").click();
    small.push(...await smallInDialog(page, members, `members dialog, renaming ${at}`));
    await members.getByTestId("group-rename-cancel").click();
    await page.keyboard.press("Escape");
    await expect(members).toHaveCount(0);
  }

  expect(small, "controls under 44 × 44 px on a phone on its side").toEqual([]);
});
