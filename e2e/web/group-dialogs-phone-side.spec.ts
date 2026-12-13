import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { chat, expect, test } from "../support/fixtures";
import { smallTargets } from "../support/touchTargets";

/*
 * A phone on its side, its camera cutout at one end and its home bar under: a group's dialogs are `<dialog>`s in the
 * top layer, so the page's own safe-area padding (#root) does not reach them. And at 768 px wide or more (844 by 390)
 * their fields and buttons, the group header's members line and ⋮, and the pinned message bar's buttons need 44 px
 * touch targets via `touch:` rather than `max-md:`.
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
  const controls = dialog.locator("button, a[href], [role=button], label[data-testid], input:not([type=hidden]):not([type=radio]):not([type=file]):not([readonly])");
  const out: string[] = [];
  for (let i = 0; i < await controls.count(); i++) {
    const control = controls.nth(i);
    if (!await control.isVisible()) continue;
    await control.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
    for (const target of await smallTargets(page, 44, "[data-measured]")) out.push(`${screen}: ${target.name} ${target.width}x${target.height} (${target.stops})`);
    await control.evaluate((el) => el.removeAttribute("data-measured"));
  }
  return out;
}

test("on a phone on its side a group's New, Share, Link ask, members, Leave dialogs and pinned bar keep inside the safe area, with 44 px targets in English and Arabic", { tag: ["@feature:app.mobile-layout", "@feature:groups.create", "@feature:groups.link.share", "@feature:groups.edit", "@feature:groups.pins"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const shots = process.env.PR_SCREENSHOT_DIR;
  const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";
  const small: string[] = [];

  for (const language of ["en", "ar"] as const) {
    const owner = await peer(`group-side-${language}`, { mobile: true, viewport: { width: 844, height: 390 } });
    const { page } = owner;
    if (language !== "en") {
      await page.evaluate((code) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: code }));
      }, language);
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    }
    await setSafeArea(page);

    await page.getByTestId("sidebar-new-more").click();
    await page.getByTestId("new-group").click();
    const newGroup = page.getByTestId("new-group-dialog");
    await newGroup.getByTestId("new-group-name").fill("Clube do livro");
    // Tapping the kind card leaves the text input so the dialog rests at 844x390 without the keyboard rule.
    await newGroup.getByTestId("new-group-kind-mesh").click();
    expect.soft(await pastSafeArea(newGroup), `${language} New group dialog 844x390`).toEqual([]);
    if (shots) await page.screenshot({ path: join(shots, `${tag}-new-group-844-${language}.png`), animations: "disabled" });
    small.push(...await smallInDialog(page, newGroup, `${language} New group dialog 844x390`));

    await newGroup.getByTestId("new-group-create").click();
    const share = page.getByTestId("group-share-dialog");
    expect.soft(await pastSafeArea(share), `${language} Share dialog 844x390`).toEqual([]);
    small.push(...await smallInDialog(page, share, `${language} Share dialog`));

    await share.getByTestId("group-link-reset").click();
    const ask = page.getByTestId("group-link-ask-dialog");
    expect.soft(await pastSafeArea(ask), `${language} Link ask dialog 844x390`).toEqual([]);
    small.push(...await smallInDialog(page, ask, `${language} Link ask dialog 844x390`));
    await ask.locator("button").first().click();
    await expect(ask).toHaveCount(0);

    await page.screenshot({ path: testInfo.outputPath(`share-844-${language}.png`) });
    await share.getByTestId("group-share-done").click();
    await expect(page.getByTestId("group-chat")).toHaveAttribute("data-status", "active");

    const field = page.locator("[data-composer] textarea");
    await field.fill("Agenda for tonight");
    await field.press("Enter");
    await chat(owner).locator("[data-message-row]").filter({ hasText: "Agenda for tonight" }).last().getByTestId("message-options").click();
    await page.getByTestId("message-menu").getByTestId("message-pin").click();
    await expect(page.getByTestId("pinned-bar")).toBeVisible();

    // The call button beside them too (a group with no call node calls directly, WISP 603): it kept the mouse's 36 px.
    await expect(page.getByTestId("p2p-group-call-join")).toBeVisible();
    for (const target of await smallTargets(page, 44, "[data-testid=group-members], [data-testid=group-options], [data-testid=p2p-group-call-join], [data-testid=pinned-bar] button")) {
      small.push(`${language} group header/pinned: ${target.name} ${target.width}x${target.height} (${target.stops})`);
    }
    if (shots) await page.screenshot({ path: join(shots, `${tag}-pinned-bar-844-${language}.png`), animations: "disabled" });

    for (const screen of [{ width: 844, height: 390 }, { width: 568, height: 320 }]) {
      const at = `${screen.width}x${screen.height}`;
      await page.setViewportSize(screen);
      await setSafeArea(page);
      await page.getByTestId("group-members").click();
      const members = page.getByTestId("group-members-dialog");
      expect.soft(await pastSafeArea(members), `${language} members dialog ${at}`).toEqual([]);
      small.push(...await smallInDialog(page, members, `${language} members dialog ${at}`));
      if (language === "en") {
        await members.getByTestId("group-rename").click();
        small.push(...await smallInDialog(page, members, `${language} members dialog, renaming ${at}`));
        await members.getByTestId("group-rename-cancel").click();
      }
      await page.keyboard.press("Escape");
      await expect(members).toHaveCount(0);

      await page.getByTestId("group-options").click();
      await page.getByTestId("group-leave").click();
      const leave = page.getByTestId("group-leave-dialog");
      expect.soft(await pastSafeArea(leave), `${language} leave dialog ${at}`).toEqual([]);
      small.push(...await smallInDialog(page, leave, `${language} leave dialog ${at}`));
      await page.keyboard.press("Escape");
      await expect(leave).toHaveCount(0);
    }
  }

  expect(small, "controls under 44 x 44 px on a phone on its side").toEqual([]);
});
