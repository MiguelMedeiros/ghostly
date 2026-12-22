import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { chat, expect, say, test, type Peer } from "../support/fixtures";
import { pair } from "../support/paired";
import { CHROMIUM_SANDBOX } from "../support/chromiumSandbox";

/**
 * Chromium's fake microphone plays this file on a loop: two seconds of a 220 Hz voice-like tone in
 * loud and quiet "syllables" (16 kHz mono PCM, generated once), so the waveform has a shape.
 */
const SAMPLE = fileURLToPath(new URL("../support/voice-sample.wav", import.meta.url));

test.use({
  launchOptions: {
    chromiumSandbox: CHROMIUM_SANDBOX,
    args: [
      "--disable-features=WebRtcHideLocalIpsWithMdns",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${SAMPLE}`,
      // Headless has no one to click play first; the tests click anyway, this only keeps it steady under load.
      "--autoplay-policy=no-user-gesture-required",
    ],
  },
});

const mic = (page: Page) => page.getByTestId("voice-record");
const voices = (peer: Peer) => chat(peer).getByTestId("voice-bubble");

/** Presses the mic with the mouse, holds it for `ms` and lets go. */
async function hold(page: Page, ms: number) {
  const box = (await mic(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "recording");
  await page.waitForTimeout(ms);
  await page.mouse.up();
}

/**
 * How far any part of a voice bubble reaches past the message bubble around it, in pixels (0: all inside).
 * #194's bubble was sized by the window (70vw), so in a 900px Desktop window its mic badge hung outside.
 */
const overhang = (bubble: Locator) =>
  bubble.evaluate((voice) => {
    const outer = voice.closest("[data-message-bubble]")!.getBoundingClientRect();
    let worst = 0;
    for (const part of [voice, ...voice.querySelectorAll("*")]) {
      const box = part.getBoundingClientRect();
      if (box.width > 0) worst = Math.max(worst, outer.left - box.left, box.right - outer.right);
    }
    return worst;
  });

/**
 * Starts keeping every media element the page plays: the voice bubble's `<audio>` is never in the DOM, and the
 * speed test reads what the engine itself was told (`playbackRate`, `preservesPitch`), not only the label.
 */
const watchAudio = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { voiceAudio?: HTMLMediaElement[] };
    if (w.voiceAudio) return;
    const seen: HTMLMediaElement[] = (w.voiceAudio = []);
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (!seen.includes(this)) seen.push(this);
      return play.call(this);
    };
  });

/** The rate and pitch setting of every media element played since `watchAudio`. */
const audioRates = (page: Page) =>
  page.evaluate(() => ((window as unknown as { voiceAudio?: HTMLMediaElement[] }).voiceAudio ?? []).map((audio) => ({ rate: audio.playbackRate, preservesPitch: audio.preservesPitch })));

/** Shift+Tab until the button with this test id has the focus, as a keyboard user reaches it. */
async function tabBackTo(page: Page, testId: string) {
  for (let step = 0; step < 8; step++) {
    await page.keyboard.press("Shift+Tab");
    if (await page.getByTestId(testId).evaluate((button) => button === document.activeElement)) return;
  }
  throw new Error(`Shift+Tab never reached ${testId}`);
}

/** How many different bar heights a waveform has: a flat line has one. */
const shapes = (bubble: Locator) =>
  bubble.locator(".voice-wave-base .voice-wave-bar").evaluateAll((bars) => new Set(bars.map((bar) => (bar as HTMLElement).style.height)).size);

test("voice messages: hold to record, the contact plays it", { tag: ["@feature:files.voice.record", "@feature:files.voice.play", "@feature:files.voice.meta", "@feature:files.paired.send"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("voice-alice"), peer("voice-bob")]);
  await pair(alice, bob);

  // Nothing typed: the mic stands where send was.
  await expect(alice.page.getByRole("button", { name: "Send message" })).toHaveCount(0);
  await expect(mic(alice.page)).not.toHaveAttribute("aria-disabled");
  await hold(alice.page, 2_600);
  await expect(alice.page.getByTestId("voice-bar")).toHaveCount(0);

  const sent = voices(alice).last();
  await expect(sent).toBeVisible();
  await expect(sent.getByTestId("voice-time")).toHaveText(/^0:0[2-3]$/);

  const received = voices(bob).last();
  await expect(received).toBeVisible({ timeout: 30_000 });
  await expect(received.getByTestId("voice-play")).toBeEnabled({ timeout: 30_000 });
  await expect(received).toHaveAttribute("data-played", "false");
  await expect(received.getByTestId("voice-unplayed")).toBeVisible();
  // The sender measured the waveform; the receiver draws it as sent, not flat.
  expect(await shapes(received)).toBeGreaterThan(3);
  expect(await shapes(received)).toBe(await shapes(sent));

  await received.getByTestId("voice-play").click();
  await expect(received).toHaveAttribute("data-state", "playing");
  await expect(received).toHaveAttribute("data-played", "true");
  await expect(received.getByTestId("voice-speed")).toHaveText("1×");
  // Real decoding: the clock moves, and the recording plays to its end.
  await expect(received.getByTestId("voice-time")).toHaveText(/^0:0[1-3]$/);
  await expect(received).toHaveAttribute("data-state", "idle", { timeout: 15_000 });
  await expect(received.getByTestId("voice-time")).toHaveText(/^0:0[2-3]$/);

  // Scrubbing: a tap half along the waveform moves the position there. Half, not three quarters: under load the
  // recording runs up to ~3.5 s, and three quarters of that is past 2.5 s, which the slider rounds to its end (3).
  const wave = received.getByTestId("voice-waveform");
  const box = (await wave.boundingBox())!;
  await bob.page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2);
  await expect(wave).toHaveAttribute("aria-valuenow", /^[12]$/);
  await expect(received.getByTestId("voice-time")).toHaveText(/^0:0[12]$/);
  // It plays on from there (seeking works in a recorder's WebM, which has no index), not from the start.
  await received.getByTestId("voice-play").click();
  await expect(received).toHaveAttribute("data-state", "playing");
  await expect(received.getByTestId("voice-time")).not.toHaveText("0:00");
  await expect(received).toHaveAttribute("data-state", "idle", { timeout: 5_000 });

  // Inside its bubble at every width, sent and received, with the speed showing: the default Desktop window
  // (900px, the sidebar beside the chat), a narrow one, and a phone.
  await received.getByTestId("voice-play").click();
  await expect(received).toHaveAttribute("data-state", "playing");
  await received.getByTestId("voice-play").click();
  await expect(received).toHaveAttribute("data-state", "paused");
  await expect(received.getByTestId("voice-speed")).toBeVisible();
  for (const width of [1280, 900, 640, 390]) {
    for (const [who, bubble] of [[bob, received], [alice, sent]] as const) {
      await who.page.setViewportSize({ width, height: 800 });
      await expect.poll(() => overhang(bubble), { message: `${width}px` }).toBeLessThanOrEqual(0.5);
    }
  }
  await bob.page.setViewportSize({ width: 1280, height: 800 });

  // Survives a reload: stored with its description, still played.
  await bob.page.reload();
  const again = voices(bob).last();
  await expect(again).toHaveAttribute("data-played", "true", { timeout: 30_000 });
  expect(await shapes(again)).toBeGreaterThan(3);

  // From the keyboard: Space plays it, and the button keeps the focus while its bytes load, so Space again pauses it
  // (disabled while loading, it lost the focus to the page and Space scrolled the chat).
  const play = again.getByTestId("voice-play");
  await expect(play).toBeEnabled({ timeout: 30_000 });
  await play.focus();
  await bob.page.keyboard.press("Space");
  await expect(again).toHaveAttribute("data-state", "playing");
  await expect(play).toBeFocused();
  await bob.page.keyboard.press("Space");
  await expect(again).toHaveAttribute("data-state", "paused");
});

/** The chat's row holding the newest bubble of this kind (a voice message, a file). */
const rowWith = (peer: Peer, testId: string) => chat(peer).locator("[data-message-row]").filter({ has: peer.page.getByTestId(testId) }).last();

test("voice messages: recorded while replying, it goes as a reply, and so does a file", { tag: ["@feature:files.voice.record", "@feature:chat.replies", "@feature:chat.replies.wire", "@feature:files.paired.send"] }, async ({ peer }) => {
  // Miguel's voice notes sent while replying arrived with no quote: the recorder sent them without the reply.
  const [alice, bob] = await Promise.all([peer("voice-reply-alice"), peer("voice-reply-bob")]);
  await pair(alice, bob);
  await say(bob, "lunch at noon?");
  // Its own text, not a quote of it: the replies below hold its words too.
  const original = chat(alice).locator("[data-message-row]").filter({ has: alice.page.getByTestId("message-text").filter({ hasText: /^lunch at noon\?$/ }) }).last();
  await expect(original).toBeVisible({ timeout: 30_000 });

  // Alice answers it with a voice message: the bar goes once it is sent.
  await original.hover();
  await original.getByTestId("message-reply-action").click();
  await expect(alice.page.getByTestId("composer-reply").getByTestId("reply-quote-snippet")).toHaveText("lunch at noon?");
  await expect(mic(alice.page)).not.toHaveAttribute("aria-disabled");
  await hold(alice.page, 1_600);
  await expect(alice.page.getByTestId("composer-reply")).toHaveCount(0);

  // Both bubbles quote Bob's message, checked against each side's history.
  const sent = rowWith(alice, "voice-bubble");
  await expect(sent.getByTestId("message-quote")).toHaveAttribute("data-state", "found");
  await expect(sent.getByTestId("reply-quote-snippet")).toHaveText("lunch at noon?");
  const received = rowWith(bob, "voice-bubble");
  await expect(received.getByTestId("voice-play")).toBeEnabled({ timeout: 30_000 });
  await expect(received.getByTestId("message-quote")).toHaveAttribute("data-state", "found");
  await expect(received.getByTestId("reply-quote-name")).toHaveText("You");
  await expect(received.getByTestId("reply-quote-snippet")).toHaveText("lunch at noon?");

  // A file from + → Document while replying goes as a reply too.
  await original.hover();
  await original.getByTestId("message-reply-action").click();
  await alice.page.getByTestId("file-input").setInputFiles({ name: "menu.txt", mimeType: "text/plain", buffer: Buffer.from("soup, bread\n") });
  await expect(alice.page.getByTestId("composer-reply")).toHaveCount(0);
  await expect(rowWith(alice, "file-bubble").getByTestId("message-quote")).toHaveAttribute("data-state", "found");
  const file = rowWith(bob, "file-bubble");
  await expect(file).toContainText("menu.txt", { timeout: 30_000 });
  await expect(file.getByTestId("message-quote")).toHaveAttribute("data-state", "found");
  await expect(file.getByTestId("reply-quote-snippet")).toHaveText("lunch at noon?");

  // The next voice message answers nothing.
  await hold(alice.page, 1_200);
  await expect(voices(bob)).toHaveCount(2, { timeout: 30_000 });
  await expect(rowWith(bob, "voice-bubble").getByTestId("message-quote")).toHaveCount(0);
});

test("voice messages: locked, one click on send sends one message (click to lock, or slide up)", { tag: ["@feature:files.voice.record", "@feature:files.paired.send"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("voice-lock-alice"), peer("voice-lock-bob")]);
  await pair(alice, bob);
  const page = alice.page;
  const bar = page.getByTestId("voice-bar");
  await expect(mic(page)).not.toHaveAttribute("aria-disabled");

  // A click records hands-free, like WhatsApp Web: the mic is the send button at once.
  await mic(page).click();
  const send = page.getByTestId("voice-send");
  await expect(send).toHaveAccessibleName("Send");
  await expect(send).toHaveAttribute("title", "Send");
  await expect(bar).toHaveAttribute("data-phase", "recording");
  await page.waitForTimeout(1_500);
  // Miguel had to click send twice: one click is all it takes.
  await send.click();
  await expect(bar).toHaveCount(0);
  await expect(voices(alice)).toHaveCount(1);
  await expect(voices(bob)).toHaveCount(1, { timeout: 30_000 });

  // Held, then slid up to the lock and let go up there: one click on send again.
  const box = (await mic(page).boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(bar).toHaveAttribute("data-phase", "recording");
  await expect(page.getByTestId("voice-lock-hint")).toBeVisible();
  await page.mouse.move(x, y - 60, { steps: 6 });
  await page.mouse.move(x, y - 130, { steps: 6 });
  await expect(bar).toHaveAttribute("data-mode", "locked");
  await page.mouse.up();
  await page.waitForTimeout(1_200);
  await expect(bar).toHaveAttribute("data-mode", "locked");
  await page.getByTestId("voice-send").click();
  await expect(bar).toHaveCount(0);
  await expect(voices(alice)).toHaveCount(2);

  // The contact gets exactly those two, nothing sent twice.
  await expect(voices(bob)).toHaveCount(2, { timeout: 30_000 });
  await page.waitForTimeout(2_000);
  await expect(voices(bob)).toHaveCount(2);
  await expect(voices(alice)).toHaveCount(2);
});

/** Its bars are a fixed number: spread over a wide window's field they stood far apart, a row of dots. */
test("voice messages: the preview of a paused recording is a compact strip beside the clock, in a wide window too", { tag: ["@feature:files.voice.record"] }, async ({ peer }, testInfo) => {
  const [alice, bob] = await Promise.all([peer("voice-wide-alice", { viewport: { width: 1600, height: 800 } }), peer("voice-wide-bob")]);
  await pair(alice, bob);
  const page = alice.page;
  const bar = page.getByTestId("voice-bar");
  await expect(mic(page)).not.toHaveAttribute("aria-disabled");
  await mic(page).click();
  await expect(bar).toHaveAttribute("data-phase", "recording");
  await page.waitForTimeout(1_500);
  await page.getByTestId("voice-pause").click();
  await expect(bar).toHaveAttribute("data-phase", "paused");

  const strip = (await page.getByTestId("voice-preview-wave").boundingBox())!;
  const field = (await bar.boundingBox())!;
  const clock = (await bar.getByTestId("voice-timer").boundingBox())!;
  expect(field.width, "a field much wider than the strip").toBeGreaterThan(600);
  expect(strip.width).toBeGreaterThan(200);
  expect(strip.width).toBeLessThanOrEqual(240);
  expect(clock.x - (strip.x + strip.width), "the clock right after the strip").toBeLessThanOrEqual(12);
  expect(field.x + field.width - (clock.x + clock.width), "both at the end, by the resume button").toBeLessThanOrEqual(64);
  await page.screenshot({ path: testInfo.outputPath("voice-preview-wide.png") });
});

test("voice messages: hands-free with a click, pause and preview, Enter, Esc; the next one plays on", { tag: ["@feature:files.voice.record", "@feature:files.voice.autoplay", "@feature:files.voice.play"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("voice-free-alice"), peer("voice-free-bob")]);
  await pair(alice, bob);
  const page = alice.page;
  await expect(mic(page)).not.toHaveAttribute("aria-disabled");

  // A click records hands-free; Esc throws it away.
  await mic(page).click();
  await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-mode", "locked");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("voice-bar")).toHaveCount(0);

  // From the keyboard, Enter on Pause pauses and Enter on the bin throws it away: both sent it (Enter sent from anywhere).
  await mic(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "recording");
  await tabBackTo(page, "voice-pause");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "paused");
  await tabBackTo(page, "voice-delete");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("voice-bar")).toHaveCount(0);
  // The focus goes to the mic, not to the page with the bin that held it.
  await expect(mic(page)).toBeFocused();

  // One held, then one hands-free with a pause, a listen and more: two in a row from Alice.
  await hold(page, 1_600);
  await expect(voices(alice)).toHaveCount(1);
  await mic(page).click();
  await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "recording");
  await page.waitForTimeout(1_500);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "paused");
  await page.getByTestId("voice-preview").click();
  await expect(page.getByRole("button", { name: "Pause playback", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await page.waitForTimeout(1_200);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("voice-bar")).toHaveCount(0);
  await expect(voices(alice)).toHaveCount(2);
  // Paused time is not recorded: about 2.7 s, however long the preview took.
  await expect(voices(alice).last().getByTestId("voice-time")).toHaveText(/^0:0[23]$/);

  await expect(voices(bob)).toHaveCount(2, { timeout: 30_000 });
  const [first, second] = [voices(bob).first(), voices(bob).last()];
  await expect(second.getByTestId("voice-play")).toBeEnabled({ timeout: 30_000 });
  await first.getByTestId("voice-play").click();
  await expect(first).toHaveAttribute("data-state", "playing");
  // The first ends, the second follows by itself.
  await expect(second).toHaveAttribute("data-state", "playing", { timeout: 15_000 });
  await expect(first).toHaveAttribute("data-state", "idle");
  await expect(second).toHaveAttribute("data-played", "true");

  // Only one at a time: starting the first again stops the second.
  await watchAudio(bob.page);
  await first.getByTestId("voice-play").click();
  await expect(first).toHaveAttribute("data-state", "playing");
  await expect(second).toHaveAttribute("data-state", "paused");

  // The speed pill, in the mic's place while it plays or waits mid-way. Paused first: a short recording would
  // end (and the pill go) between two taps.
  await first.getByTestId("voice-play").click();
  await expect(first).toHaveAttribute("data-state", "paused");
  const pill = first.getByRole("button", { name: "Playback speed 1×" });
  await expect(pill).toHaveText("1×");
  await expect(first.getByTestId("voice-mic")).toHaveCount(0);
  // Shared by every voice message: 1× → 1.5× → 2×, and what the engine plays at, with the pitch kept.
  await first.getByTestId("voice-speed").click();
  await expect(first.getByTestId("voice-speed")).toHaveText("1.5×");
  await expect(second.getByTestId("voice-speed")).toHaveText("1.5×");
  await first.getByTestId("voice-speed").click();
  await expect(first.getByRole("button", { name: "Playback speed 2×" })).toHaveText("2×");
  await expect(second.getByTestId("voice-speed")).toHaveText("2×");
  await expect.poll(() => audioRates(bob.page)).toEqual([{ rate: 2, preservesPitch: true }]);
  // It plays on at 2× from where it was, and the next one follows at 2× too.
  await first.getByTestId("voice-play").click();
  await expect(second).toHaveAttribute("data-state", "playing", { timeout: 15_000 });
  await expect.poll(() => audioRates(bob.page)).toEqual([{ rate: 2, preservesPitch: true }, { rate: 2, preservesPitch: true }]);
  await expect(second).toHaveAttribute("data-state", "idle", { timeout: 15_000 });

  // Remembered on this device: after a reload, the next voice message starts at 2×.
  await bob.page.reload();
  const again = voices(bob).first();
  await expect(again.getByTestId("voice-play")).toBeEnabled({ timeout: 30_000 });
  await watchAudio(bob.page);
  await again.getByTestId("voice-play").click();
  await expect(again.getByTestId("voice-speed")).toHaveText("2×");
  await expect.poll(() => audioRates(bob.page)).toEqual([{ rate: 2, preservesPitch: true }]);
});

test("voice messages: on a phone the recorder's hint stays on the screen in a longer language", { tag: ["@feature:files.voice.record", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  // On one line, "Demasiado corto. Mantén pulsado para grabar, suelta para enviar" ran 36 px past the left edge at 375 px.
  const [alice, bob] = await Promise.all([peer("voice-hint-alice", { mobile: true, viewport: { width: 320, height: 700 } }), peer("voice-hint-bob")]);
  await pair(alice, bob);
  const page = alice.page;
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "es" }));
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", /^es/);

  // A tap on the mic with a finger: the hint says how it works. Down and up in one go: sent one by one, a loaded runner
  // put 350 ms and more between them, a hold long enough to record and send a voice message instead.
  await mic(page).evaluate((button) => {
    const box = button.getBoundingClientRect();
    const finger = { pointerId: 7, pointerType: "touch", isPrimary: true, button: 0, bubbles: true, cancelable: true, composed: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
    button.dispatchEvent(new PointerEvent("pointerdown", { ...finger, buttons: 1 }));
    button.dispatchEvent(new PointerEvent("pointerup", { ...finger, buttons: 0 }));
  });
  const hint = page.getByTestId("voice-hint");
  await expect(hint).toHaveText("Mantén pulsado para grabar, suelta para enviar");
  // Its longest line, in the same box: a hold between 300 and 500 ms, which shows it, is too fine a timing to ask for.
  const edges = await hint.evaluate((element) => {
    element.textContent = "Demasiado corto. Mantén pulsado para grabar, suelta para enviar";
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, width: document.documentElement.clientWidth };
  });
  expect(edges.left).toBeGreaterThanOrEqual(0);
  expect(edges.right).toBeLessThanOrEqual(edges.width);
});

test("voice messages: on a phone a slide past the line and let go throws it away; slid back, it sends", { tag: ["@feature:files.voice.record", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  // A slide meant to cancel went out as ~3 s of silence, and the hint slid over the field's edge as a block.
  const [alice, bob] = await Promise.all([peer("voice-slide-alice", { mobile: true }), peer("voice-slide-bob")]);
  await pair(alice, bob);
  const page = alice.page;
  const cdp = await alice.context.newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", at?: { x: number; y: number }) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: at ? [{ x: at.x, y: at.y }] : [] });
  const slide = async (from: { x: number; y: number }, dx: number) => {
    for (let step = 1; step <= 8; step++) await touch("touchMove", { x: from.x + (dx * step) / 8, y: from.y });
  };
  const bar = page.getByTestId("voice-bar");
  const box = (await mic(page).boundingBox())!;
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // Past the line: still recording, the bin shows and the mic went with the finger; let go there, nothing is sent.
  await touch("touchStart", start);
  await expect(bar).toHaveAttribute("data-phase", "recording");
  await page.waitForTimeout(1_200);
  await slide(start, -60);
  await expect(bar).not.toHaveAttribute("data-cancel");
  await expect(page.getByTestId("voice-slide")).toHaveText("Slide to cancel");
  await slide(start, -150);
  await expect(bar).toHaveAttribute("data-cancel", "armed");
  await expect(page.getByTestId("voice-slide")).toHaveText("Release to cancel");
  const moved = (await mic(page).boundingBox())!;
  expect(start.x - (moved.x + moved.width / 2)).toBeGreaterThan(90);
  // The hint is a line inside the field, not a block over its edge.
  const [field, hint] = await Promise.all([bar.boundingBox(), page.getByTestId("voice-slide").boundingBox()]);
  expect(hint!.y).toBeGreaterThan(field!.y + 4);
  expect(hint!.y + hint!.height).toBeLessThan(field!.y + field!.height - 4);
  await touch("touchEnd");
  await expect(bar).toHaveCount(0);
  await expect(page.getByTestId("voice-binned")).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(voices(alice)).toHaveCount(0);

  // Past the line and back, let go: it sends.
  await touch("touchStart", start);
  await expect(bar).toHaveAttribute("data-phase", "recording");
  await page.waitForTimeout(1_200);
  await slide(start, -150);
  await expect(bar).toHaveAttribute("data-cancel", "armed");
  await slide({ x: start.x - 150, y: start.y }, 140);
  await expect(bar).not.toHaveAttribute("data-cancel");
  await touch("touchEnd");
  await expect(voices(alice)).toHaveCount(1);
  await expect(voices(bob)).toHaveCount(1, { timeout: 30_000 });
  await cdp.detach();
});

test("voice messages: on a phone a long status reads whole under the time, not cut with …", { tag: ["@feature:files.voice.play", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  // At 375 px "· Mis en pause par votre contact · 0% sur 44,5 Ko" needed 242 px of the 200 beside the time: cut before its 0%.
  const [alice, bob] = await Promise.all([peer("voice-status-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("voice-status-bob")]);
  await pair(alice, bob);
  const page = alice.page;
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "fr" }));
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", /^fr/);
  // The note's bytes (frames over 2 KB) stay in Alice's page, so it stays on its way; its message and the link's own
  // frames still go.
  await page.evaluate(() => {
    const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void;
    RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
      const bytes = data as { byteLength?: number; size?: number; length?: number };
      if ((bytes.byteLength ?? bytes.size ?? bytes.length ?? 0) <= 2048) send.call(this, data);
    } as RTCDataChannel["send"];
  });
  await mic(page).click();
  await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-mode", "locked");
  await expect(page.getByTestId("voice-timer")).toHaveText("0:06", { timeout: 15_000 });
  await page.getByTestId("voice-send").click();
  // Bob pauses it: Alice's says by whom, how far and how large.
  await voices(bob).last().getByTestId("voice-pause-transfer").click();
  const status = voices(alice).last().getByTestId("voice-status");
  await expect(status).toHaveText(/^· Mis en pause par votre contact · \d+% sur [\d,]+\sKo$/, { timeout: 30_000 });
  const box = await status.evaluate((element) => ({
    cut: element.scrollWidth > element.clientWidth + 1,
    right: element.getBoundingClientRect().right,
    bubble: element.closest("[data-testid=voice-bubble]")!.getBoundingClientRect().right,
  }));
  expect(box.cut, "the status is not cut with …").toBe(false);
  expect(box.right).toBeLessThanOrEqual(box.bubble + 1);
  expect(await overhang(voices(alice).last())).toBeLessThanOrEqual(1);
});

// Beside Keep and Discard, the question had what was left of the bar on one line: "¿Descartar …" in Spanish at 375 px.
// On its side the window is wide but the chat beside the list is not (about 330 px): the question was cut to "¿De…".
const ASKING_PHONES = [
  { name: "on a phone", viewport: { width: 375, height: 667 } },
  { name: "on a phone on its side", viewport: { width: 844, height: 390 } },
];
for (const phone of ASKING_PHONES) test(`voice messages: ${phone.name} the recorder's Discard question reads whole in every language`, { tag: ["@feature:files.voice.record", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer(`voice-ask-alice-${phone.viewport.width}`, { mobile: true, viewport: phone.viewport }), peer(`voice-ask-bob-${phone.viewport.width}`)]);
  await pair(alice, bob);
  const page = alice.page;
  for (const language of ["es", "fr", "ja", "ar"]) {
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await mic(page).click();
    await expect(page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "recording");
    // Past the 3 s a recording is thrown away without asking.
    await expect(page.getByTestId("voice-timer")).toHaveText("0:04", { timeout: 15_000 });
    await page.keyboard.press("Escape");
    const ask = page.getByTestId("voice-confirm");
    await expect(ask).toBeVisible();
    const question = await ask.locator(".voice-confirm-text").evaluate((text) => {
      const box = text.getBoundingClientRect();
      // Drawn on top where it stands: not under the messages, the composer or the screen's edge.
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return { cut: text.scrollWidth > text.clientWidth || text.scrollHeight > text.clientHeight, left: box.left, right: box.right, width: document.documentElement.clientWidth, onTop: !!top && text.contains(top) };
    });
    expect(question, language).toEqual({ cut: false, left: expect.any(Number), right: expect.any(Number), width: phone.viewport.width, onTop: true });
    expect(question.left, language).toBeGreaterThanOrEqual(0);
    expect(question.right, language).toBeLessThanOrEqual(question.width);
    await ask.getByTestId("voice-confirm-discard").click();
    await expect(page.getByTestId("voice-bar")).toBeHidden();
  }
});
