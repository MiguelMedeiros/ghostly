import { writeFileSync } from "node:fs";
import { chat, expect, test } from "../support/fixtures";
import { pair } from "../support/paired";
import { smallTargets } from "../support/touchTargets";

/**
 * A touch screen 768 px or wider: a phone on its side and a tablet. A file's and a voice message's controls were sized
 * for a thumb with `max-md:` alone, which stops at 768 px: here a file offer's Accept and Decline took taps on 61 × 24
 * and 65 × 24 px, Pause, Resume and Cancel 21 px tall, the ⓘ beside the status 33 × 33 and the speed pill 42 × 27.
 */
for (const screen of [{ name: "a phone on its side", width: 874, height: 402 }, { name: "a tablet on its side", width: 1024, height: 768 }]) {
  test(`on ${screen.name} a file's Accept, Decline, Pause, Resume, Cancel and ⓘ and a voice message's speed are 44 px targets`, { tag: ["@feature:app.mobile-layout", "@feature:files.large.offer", "@feature:files.large.resume", "@feature:files.voice.play"] }, async ({ peer }, testInfo) => {
    test.setTimeout(4 * 60_000);
    const [alice, bob] = await Promise.all([peer(`file-wide-alice-${screen.width}`, { mobile: true, viewport: { width: screen.width, height: screen.height } }), peer(`file-wide-bob-${screen.width}`)]);
    await pair(alice, bob);
    const { page } = alice;
    const small: string[] = [];
    const measure = async (state: string, names: RegExp) => {
      for (const target of await smallTargets(page)) if (names.test(target.name)) small.push(`${state}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await page.screenshot({ path: testInfo.outputPath(`${state.replace(/\W+/g, "-")}.png`) });
    };

    // Over the 25 MiB a receiver takes without asking: an offer, then a file of Alice's waiting for Bob's answer.
    const offered = testInfo.outputPath("offered.bin");
    writeFileSync(offered, Buffer.alloc(26 * 1024 * 1024, 7));
    await bob.page.getByTestId("file-input").setInputFiles(offered);
    const incoming = page.getByTestId("file-bubble").filter({ hasText: "offered.bin" });
    await expect(incoming.getByTestId("file-accept")).toBeVisible({ timeout: 60_000 });
    await incoming.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await measure("file offer", /file-/);
    await incoming.getByTestId("file-decline").click();
    // Declined: an ⓘ beside its status says more.
    await expect(incoming.getByTestId("file-why")).toBeVisible();
    await incoming.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await measure("declined file (ⓘ)", /file-/);

    const sent = testInfo.outputPath("sent.bin");
    writeFileSync(sent, Buffer.alloc(60 * 1024 * 1024, 7));
    await page.getByTestId("file-input").setInputFiles(sent);
    const outgoing = page.getByTestId("file-bubble").filter({ hasText: "sent.bin" });
    await expect(outgoing.getByTestId("file-cancel")).toBeVisible({ timeout: 60_000 });
    await outgoing.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await measure("file waiting for its answer (Cancel)", /file-/);
    await bob.page.getByTestId("file-bubble").filter({ hasText: "sent.bin" }).getByTestId("file-accept").click({ timeout: 60_000 });
    await outgoing.getByTestId("file-pause").click({ timeout: 60_000 });
    await expect(outgoing.getByTestId("file-resume")).toBeVisible();
    await outgoing.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await measure("paused file (Resume, Cancel)", /file-/);
    await outgoing.getByTestId("file-cancel").click();

    // A voice message played and paused mid-way: its speed pill shows.
    const mic = bob.page.getByTestId("voice-record");
    await expect(mic).not.toHaveAttribute("aria-disabled");
    await mic.focus();
    await bob.page.keyboard.press("Enter");
    await expect(bob.page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "recording");
    await bob.page.waitForTimeout(3_000);
    await bob.page.getByTestId("voice-send").click();
    const note = chat(alice).getByTestId("voice-bubble").last();
    await expect(note.getByTestId("voice-play")).toBeEnabled({ timeout: 30_000 });
    await note.getByTestId("voice-play").click();
    await expect(note).toHaveAttribute("data-state", "playing");
    await note.getByTestId("voice-play").click();
    await expect(note).toHaveAttribute("data-state", "paused");
    await note.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await measure("voice message paused (speed)", /voice-/);

    expect(small, `a file's and a voice message's controls under 44 × 44 px on ${screen.name}`).toEqual([]);
  });
}
