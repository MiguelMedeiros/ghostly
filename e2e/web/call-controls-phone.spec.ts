import type { BrowserContext, Locator, Page } from "@playwright/test";
import { connect, expect, link, test, type Peer } from "../support/fixtures";
import { watchCalls } from "../support/callTrace";
import { iosKeyboard, keyboard } from "../support/keyboard";
import { smallTargets } from "../support/touchTargets";

/**
 * A call's buttons stay round and off the edges on a narrow screen. With Share screen (a browser that can capture one,
 * in a narrow window) the row had five buttons of 64 px with 32 px between them: wider than 375 px, so flex squeezed
 * four of them into ovals pressed against both edges. A phone's browser has no screen capture, but its video call has
 * four: microphone, camera (once the video lane is open), devices and hang up, 360 px with those gaps, past a 320 px
 * phone. A narrow desktop window (320 to 360 px) has all five: 328 px of buttons even with 8 px gaps, wider than 320 px
 * and edge to edge at 360. The row is measured once all of them are there, and keeps 8 px clear of each edge.
 */
/** Buttons of the row that are squeezed out of round (flex shrinks them) or reach the screen's edges. */
const misshapen = (page: Page) => page.getByTestId("call-hang-up").evaluate((hangUp) => {
  const width = document.documentElement.clientWidth;
  return [...hangUp.parentElement!.children].map((b) => b.getBoundingClientRect())
    .filter((r) => r.width > 0 && (Math.abs(r.width - r.height) > 1 || r.left < 8 || r.right > width - 8))
    .map((r) => `${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.left)}..${Math.round(r.right)} of ${width}`);
});

const rows = [
  { width: 320, share: false, mobile: true },
  { width: 375, share: true, mobile: true },
  { width: 320, share: true, mobile: false },
  { width: 360, share: true, mobile: false },
];
for (const { width, share, mobile } of rows) {
  test(`the call's buttons fit a ${width} px ${mobile ? "phone" : "desktop window"}${share ? ", Share screen too" : ""}`, { tag: ["@feature:calls.video"] }, async ({ peer }) => {
    const alice = await peer("alice");
    const bob: Peer = await peer("bob", { mobile, viewport: { width, height: 740 } });
    // A phone's browser has no screen capture, so its row has no Share screen button.
    if (!share) {
      await bob.page.addInitScript(() => { delete (MediaDevices.prototype as { getDisplayMedia?: unknown }).getDisplayMedia; });
      await bob.page.reload();
      await expect(bob.page.getByTitle("New Chat")).toBeVisible();
    }
    await link(alice, bob);
    await connect(alice, bob);
    await alice.page.getByTestId("call-video").click();
    await bob.page.getByTitle("Accept video call").click();
    await expect(bob.page.getByTestId("call-hang-up")).toBeVisible();
    await expect(bob.page.getByTestId("call-camera")).toBeVisible();
    await expect(bob.page.getByTestId("call-devices")).toBeVisible();
    await expect(bob.page.getByTestId("share-screen")).toHaveCount(share ? 1 : 0);
    await expect.poll(() => misshapen(bob.page)).toEqual([]);
    await bob.page.getByTestId("call-hang-up").click();
  });
}

/** The incoming call's Decline / Accept / Accept with video: squeezed out of round, or reaching the screen's edges. */
const misshapenAnswer = (page: Page) => page.getByTitle("Decline").evaluate((decline) => {
  const width = document.documentElement.clientWidth;
  return [...decline.parentElement!.children].map((b) => b.getBoundingClientRect())
    .filter((r) => r.width > 0 && (Math.abs(r.width - r.height) > 1 || r.left < 4 || r.right > width - 4))
    .map((r) => `${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.left)}..${Math.round(r.right)} of ${width}`);
});

for (const width of [320, 375]) {
  test(`a video call ringing on a ${width} px phone: its three buttons stay round`, { tag: ["@feature:calls.video", "@feature:app.mobile-layout"] }, async ({ peer }) => {
    const alice = await peer("alice");
    const bob: Peer = await peer("bob", { mobile: true, viewport: { width, height: 740 } });
    await link(alice, bob);
    await connect(alice, bob);
    await alice.page.getByTestId("call-video").click();
    await expect(bob.page.getByTitle("Accept video call")).toBeVisible();
    // Three 72px buttons with 48px between them were wider than a 320px screen less its sides: ovals 53px wide.
    await expect.poll(() => misshapenAnswer(bob.page)).toEqual([]);
    await bob.page.getByTitle("Decline").click();
  });
}

test("a video call ringing on a 320 px phone: a long name with no space in it wraps inside the screen", { tag: ["@feature:calls.video", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const alice = await peer("alice");
  const bob = await peer("bob", { mobile: true, viewport: { width: 320, height: 640 } });
  await link(alice, bob);
  await connect(alice, bob);
  // The longest name a contact can be given, one word: it was drawn in one line past both of the screen's edges, the
  // ringing card's text widened with it.
  const name = "W".repeat(30);
  await bob.page.getByTitle("Click to set a name").click();
  await bob.page.getByPlaceholder("Set a name...").fill(name);
  await bob.page.getByPlaceholder("Set a name...").press("Enter");
  await expect(bob.page.getByTestId("chat-name")).toHaveText(name);
  await alice.page.getByTestId("call-video").click();
  const ringing = bob.page.getByTestId("incoming-call");
  await expect(ringing.getByText(name, { exact: true })).toBeVisible();
  const outside = () => ringing.evaluate((card) => {
    const width = document.documentElement.clientWidth;
    return [...card.querySelectorAll("p")].map((p) => p.getBoundingClientRect())
      .filter((r) => r.left < 0 || r.right > width).map((r) => `${Math.round(r.left)}..${Math.round(r.right)} of ${width}`);
  });
  await expect.poll(outside).toEqual([]);
  await bob.page.getByTitle("Decline").click();
});

/** Plays an iPhone 17's safe area (Chromium's DevTools protocol): the status bar and Dynamic Island, the home indicator. */
async function safeArea(page: Page, insets: { top: number; right: number; bottom: number; left: number }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
}

test("an installed iPhone: the call's corner button stays clear of the status bar, and of the notch on its side", { tag: ["@feature:calls.video", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const alice = await peer("alice");
  const bob = await peer("bob", { mobile: true, viewport: { width: 402, height: 874 } });
  await link(alice, bob);
  await connect(alice, bob);
  await safeArea(bob.page, { top: 62, right: 0, bottom: 34, left: 0 });
  await alice.page.getByTestId("call-video").click();
  await bob.page.getByTitle("Accept video call").click();
  const corner = bob.page.getByTestId("call-minimize");
  await expect(corner).toBeVisible();
  // Upright: below the status bar (62px on an iPhone 17; black-translucent, the page runs under it). It was at 16.
  await expect.poll(async () => (await corner.boundingBox())!.y).toBeGreaterThanOrEqual(62);

  // On its side, the Dynamic Island at the left end: past it.
  await bob.page.setViewportSize({ width: 874, height: 402 });
  await safeArea(bob.page, { top: 0, right: 62, bottom: 20, left: 62 });
  await expect.poll(async () => (await corner.boundingBox())!.x).toBeGreaterThanOrEqual(62);
  // The small window keeps its button in its own corner.
  await corner.click();
  await expect(bob.page.getByTestId("call-window")).toHaveAttribute("data-mini", "true");
  const small = (await bob.page.getByTestId("call-window").boundingBox())!, button = (await corner.boundingBox())!;
  expect(button.x - small.x).toBeLessThan(20);
  await bob.page.getByTestId("call-hang-up").click();
});

/** Buttons of the small call window's row that are out of round or not wholly inside the window. */
const outsideSmall = (page: Page) => page.getByTestId("call-window").evaluate((small) => {
  const box = small.getBoundingClientRect();
  const row = small.querySelector("[data-testid=call-hang-up]")!.parentElement!;
  return [...row.children].map((b) => b.getBoundingClientRect())
    .filter((r) => r.width > 0 && (Math.abs(r.width - r.height) > 1 || r.left < box.left + 2 || r.right > box.right - 2))
    .map((r) => `${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.left - box.left)}..${Math.round(r.right - box.left)} of ${Math.round(box.width)}`);
});

const smallRows = [
  { name: "a 600 px desktop window, where it opens at its narrowest", viewport: { width: 600, height: 800 }, narrowest: false },
  { name: "a desktop window, made as narrow as it goes", viewport: { width: 1280, height: 800 }, narrowest: true },
];
for (const { name, viewport, narrowest } of smallRows) {
  test(`the small call window keeps its five buttons inside it: ${name}`, { tag: ["@feature:calls.mini-window"] }, async ({ peer }) => {
    const alice = await peer("alice");
    // The small window's narrowest (190 px), as a person leaves it after pulling a corner in.
    const bob: Peer = await peer("bob", { viewport, ...(narrowest ? { beforeOpen: async (context) => { await context.addInitScript(() => localStorage.setItem("ghostly_call_window_box", JSON.stringify({ x: 900, y: 500, w: 190, h: 128 }))); } } : {}) });
    await link(alice, bob);
    await connect(alice, bob);
    await alice.page.getByTestId("call-audio").click();
    await bob.page.getByTitle("Accept audio call").click();
    await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");
    await bob.page.getByTestId("call-minimize").click();
    const small = bob.page.getByTestId("call-window");
    await expect(small).toHaveAttribute("data-mini", "true");
    await expect.poll(async () => Math.round((await small.boundingBox())!.width)).toBe(190);
    // Microphone, camera, devices, Share screen and hang up: 230 px with their 10 px gaps, in 190. Hang up was cut in half.
    await expect(bob.page.getByTestId("share-screen")).toBeVisible();
    await expect.poll(() => outsideSmall(bob.page)).toEqual([]);
    // The two at the ends take a click, not the corner grips beside them.
    await bob.page.getByTestId("call-mute").click();
    await expect(bob.page.getByTestId("call-mute")).toHaveAttribute("title", "Unmute");
    await bob.page.getByTestId("call-hang-up").click();
    await expect(alice.page.getByTestId("call-status")).toHaveCount(0);
  });
}

/**
 * A phone's small call window: its corner button took taps on 30 × 30 px and its five buttons on 32 × 32, 5 px apart,
 * Hang up beside Share screen, where a thumb aimed at Share screen could end the call. Each takes a tap on 44 px now,
 * and Hang up stands apart from the others.
 */
test("on a phone the small call window's buttons are 44 px targets, Hang up apart from Share screen", { tag: ["@feature:calls.mini-window", "@feature:app.mobile-layout"] }, async ({ peer }, testInfo) => {
  const alice = await peer("alice");
  const bob = await peer("bob", { mobile: true, viewport: { width: 375, height: 667 } });
  await link(alice, bob);
  await connect(alice, bob);
  await alice.page.getByTestId("call-audio").click();
  await bob.page.getByTitle("Accept audio call").click();
  await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");
  await bob.page.getByTestId("call-minimize").click();
  const small = bob.page.getByTestId("call-window");
  await expect(small).toHaveAttribute("data-mini", "true");
  await expect(bob.page.getByTestId("share-screen")).toBeVisible();
  await bob.page.screenshot({ path: testInfo.outputPath("small-call-window-375.png") });

  // Every one of them is there to tap (none under a corner grip or out of the window), on 44 × 44 px.
  const ids = ["call-minimize", "call-mute", "call-camera", "call-devices", "share-screen", "call-hang-up"];
  const reached = await small.evaluate((el, ids) => ids.filter((id) => {
    const b = el.querySelector(`[data-testid=${id}]`)!.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return !!hit?.closest(`[data-testid=${id}]`);
  }), ids);
  expect(reached).toEqual(ids);
  const tiny = (await smallTargets(bob.page, 44, "[data-testid=call-window] button")).map((t) => `${t.name} ${t.width}×${t.height} (${t.stops})`);
  expect(tiny, "the small window's buttons under 44 × 44 px").toEqual([]);
  // Hang up is kept apart: a tap that misses Share screen by a few px lands on neither.
  const share = (await bob.page.getByTestId("share-screen").boundingBox())!, hangUp = (await bob.page.getByTestId("call-hang-up").boundingBox())!;
  expect(hangUp.x - (share.x + share.width), "room between Share screen and Hang up").toBeGreaterThanOrEqual(12);

  await bob.page.getByTestId("call-mute").click();
  await expect(bob.page.getByTestId("call-mute")).toHaveAttribute("title", "Unmute");
  await bob.page.getByTestId("call-hang-up").click();
  await expect(alice.page.getByTestId("call-status")).toHaveCount(0);
});

/**
 * The small call window's state line ("Audio call" and the clock), measured against the window's corner button, the
 * own camera's preview of a video call and its edges: what of it lies under one of them or is cut, and whether the
 * words are shown beside the clock.
 */
const stateLine = (page: Page) => page.getByTestId("call-window").evaluate((small) => {
  const box = small.getBoundingClientRect();
  const button = small.querySelector("[data-testid=call-minimize]")!.getBoundingClientRect();
  const preview = small.querySelector("[data-testid=call-self-view]")?.getBoundingClientRect();
  const over = (r: DOMRect, o: DOMRect) => r.left < o.right && r.right > o.left && r.top < o.bottom && r.bottom > o.top;
  const line = small.querySelector("[data-testid=call-status]")!;
  const shown = line.getBoundingClientRect();
  const wrong: string[] = [];
  let words = false;
  for (const part of line.children) {
    const r = part.getBoundingClientRect();
    const clock = part === line.lastElementChild;
    // The words leave the line when the window is too narrow for them: the clock never does.
    if (!clock && r.top >= shown.bottom - 1) continue;
    if (!clock) words = true;
    const where = `${part.textContent} at ${Math.round(r.left - box.left)}..${Math.round(r.right - box.left)} of ${Math.round(box.width)}`;
    if (over(r, button)) wrong.push(`under the button: ${where}`);
    if (preview && over(r, preview)) wrong.push(`under the preview: ${where}`);
    if (r.left < box.left || r.right > box.right || part.scrollWidth > part.clientWidth + 1) wrong.push(`cut: ${where}`);
  }
  return { wrong, words };
});

for (const language of ["pt", "ar"]) {
  test(`a phone's small call window shows its state line clear of the corner button: ${language}`, { tag: ["@feature:calls.mini-window", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
    const alice = await peer("alice");
    const bob: Peer = await peer("bob", { mobile: true, viewport: { width: 375, height: 740 } });
    await link(alice, bob);
    await connect(alice, bob);
    await bob.page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await bob.page.reload();
    await expect(bob.page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await expect(bob.page.getByTestId("call-audio")).toBeEnabled({ timeout: 30_000 });
    await bob.page.getByTestId("call-audio").click();
    await alice.page.getByTitle("Accept audio call").click();
    await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");
    await bob.page.getByTestId("call-minimize").click();
    const small = bob.page.getByTestId("call-window");
    await expect(small).toHaveAttribute("data-mini", "true");
    // A phone opens it at its narrowest (264 px on a touch screen; the line was measured at 190 before then).
    await expect.poll(async () => Math.round((await small.boundingBox())!.width)).toBe(264);
    // "Chamada de áudio 00:05" was centred over the whole 190 px and started at 27: behind the button, which ends at 38.
    await expect.poll(async () => (await stateLine(bob.page)).wrong).toEqual([]);
    await bob.page.getByTestId("call-hang-up").click();
    await expect(alice.page.getByTestId("call-status")).toHaveCount(0);
  });
}

for (const width of [320, 414]) {
  test(`a ${width} px phone's small window of a video call shows its clock clear of the own camera's preview`, { tag: ["@feature:calls.mini-window", "@feature:calls.video", "@feature:app.mobile-layout"] }, async ({ peer }) => {
    const alice = await peer("alice");
    const bob: Peer = await peer("bob", { mobile: true, viewport: { width, height: 740 } });
    await link(alice, bob);
    await connect(alice, bob);
    await alice.page.getByTestId("call-video").click();
    await bob.page.getByTitle("Accept video call").click();
    await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");
    await bob.page.getByTestId("call-minimize").click();
    const small = bob.page.getByTestId("call-window");
    await expect(small).toHaveAttribute("data-mini", "true");
    await expect.poll(async () => Math.round((await small.boundingBox())!.width)).toBe(264);
    await expect(bob.page.getByTestId("call-self-view")).toBeVisible();
    // The clock was centred between the corner button and the right edge, and its last 11 px ran under the preview.
    await expect.poll(async () => (await stateLine(bob.page)).wrong).toEqual([]);
    await bob.page.getByTestId("call-hang-up").click();
    await expect(alice.page.getByTestId("call-status")).toHaveCount(0);
  });
}

/**
 * Makes the call's connection in this page say its ICE went `disconnected` (paired-calls.spec.ts): the call shows
 * Reconnecting... and restarts ICE. The page must be watched with `watchCalls` from before the call.
 */
const loseIce = (peer: Peer) => peer.page.evaluate(() => {
  const recorded = (globalThis as unknown as { __callPcs?: { pc: RTCPeerConnection }[] }).__callPcs ?? [];
  const pc = recorded.map((r) => r.pc).filter((pc) => pc.getTransceivers().length > 0).pop();
  if (!pc) throw new Error("no call connection");
  Object.defineProperty(pc, "iceConnectionState", { configurable: true, get: () => "disconnected" });
  pc.oniceconnectionstatechange?.(new Event("iceconnectionstatechange"));
});

/** The whole window's state line: its parts that lie under the corner button. */
const underCorner = (page: Page) => page.getByTestId("call-window").evaluate((win) => {
  const button = win.querySelector("[data-testid=call-minimize]")!.getBoundingClientRect();
  return [...win.querySelectorAll("[data-testid=call-status] > span")].flatMap((part) => [...part.getClientRects()]
    .filter((r) => r.left < button.right && r.right > button.left && r.top < button.bottom && r.bottom > button.top)
    .map((r) => `${part.textContent} at ${Math.round(r.left)}..${Math.round(r.right)}, ${Math.round(r.top)}..${Math.round(r.bottom)}`));
});

for (const language of ["es", "pt", "it"]) {
  test(`a 320 px phone's call says Reconnecting clear of the corner button: ${language}`, { tag: ["@feature:calls.reconnect", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
    const alice = await peer("alice");
    const bob: Peer = await peer("bob", { mobile: true, viewport: { width: 320, height: 640 } });
    await link(alice, bob);
    await connect(alice, bob);
    await bob.page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await bob.page.reload();
    await expect(bob.page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await watchCalls(bob.page);
    await expect(bob.page.getByTestId("call-audio")).toBeEnabled({ timeout: 30_000 });
    await bob.page.getByTestId("call-audio").click();
    await alice.page.getByTitle("Accept audio call").click();
    const status = bob.page.getByTestId("call-status");
    await expect(status).toHaveAttribute("data-state", "connected");
    await loseIce(bob);
    await expect(status).toHaveAttribute("data-reconnecting", "true");
    await bob.page.screenshot({ path: testInfo.outputPath(`reconnecting-320-${language}.png`) });
    // "Llamada de audio  Reconectando..." was centred over the whole 320 px and started at 49: under the button (16..60).
    await expect.poll(() => underCorner(bob.page)).toEqual([]);
    await bob.page.getByTestId("call-hang-up").click();
    await expect(alice.page.getByTestId("call-status")).toHaveCount(0);
  });
}

/** The page stops (or, with null, starts again) listing this device, and hears that the devices changed (media-devices.spec.ts). */
const unplug = (peer: Peer, deviceId: string | null) => peer.page.evaluate((deviceId) => {
  const media = navigator.mediaDevices as MediaDevices & { real?: MediaDevices["enumerateDevices"]; hidden?: string | null };
  media.real ??= media.enumerateDevices.bind(media);
  media.hidden = deviceId;
  media.enumerateDevices = async () => (await media.real!()).filter((d) => d.deviceId !== media.hidden);
  media.dispatchEvent(new Event("devicechange"));
}, deviceId);

/**
 * The notice that the chosen microphone is back: its Switch back took taps on 84 × 24 px and its × on 20 × 20, the only
 * controls of the call window under 44 px, 12 px apart. Each takes a tap on 44 px now, and neither on the other's box.
 */
test("on a phone the device notice's Switch back and close are 44 px targets", { tag: ["@feature:calls.devices", "@feature:app.mobile-layout"] }, async ({ peer }, testInfo) => {
  const alice = await peer("alice");
  const bob = await peer("bob", { mobile: true, viewport: { width: 375, height: 740 } });
  await link(alice, bob);
  await connect(alice, bob);
  await bob.page.getByTestId("call-audio").click();
  await alice.page.getByTitle("Accept audio call").click();
  await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");

  // A microphone of its own chosen in the call, then gone and back (Chromium's fake ones cannot be unplugged).
  const first = await bob.page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === "audioinput" && d.label === "Fake Audio Input 1")!.deviceId);
  await bob.page.getByTestId("call-devices").click();
  await bob.page.locator(`[data-testid=call-device-audioinput][data-device-id="${first}"]`).click();
  await expect(bob.page.getByTestId("call-devices-menu")).toHaveCount(0);
  const notice = bob.page.getByTestId("call-device-notice");
  await unplug(bob, first);
  await expect(notice).toHaveAttribute("data-type", "lost");
  await unplug(bob, null);
  await expect(notice).toHaveAttribute("data-type", "back");
  await bob.page.screenshot({ path: testInfo.outputPath("device-notice-375.png") });

  const small = (await smallTargets(bob.page, 44, "[data-testid=call-device-notice] button")).map((t) => `${t.name} ${t.width}×${t.height} (${t.stops})`);
  expect(small, "the notice's buttons under 44 × 44 px").toEqual([]);
  // Drawn as before, and a tap just inside the edge of one that faces the other still lands on it.
  const sw = bob.page.getByTestId("call-device-switch-back"), close = notice.getByRole("button", { name: "Close" });
  expect((await sw.boundingBox())!.height, "Switch back drawn as before").toBeLessThan(30);
  const own = await notice.evaluate((el) => {
    const [a, b] = [...el.querySelectorAll("button")].map((x) => x.getBoundingClientRect());
    const at = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ?? document.elementFromPoint(x, y)?.closest("button")?.dataset.testid;
    return [at(a.right - 1, a.top + a.height / 2), at(b.left + 1, b.top + b.height / 2)];
  });
  expect(own).toEqual(["call-device-switch-back", "Close"]);
  await close.click();
  await expect(notice).toHaveCount(0);
  await bob.page.getByTestId("call-hang-up").click();
});

/** A notice's words: how much of them is cut, and whether the notice stays on the screen. */
const wholeText = (notice: Locator) => notice.evaluate((el) => {
  const words = el.querySelector("span")!, box = el.getBoundingClientRect();
  return { cut: words.scrollWidth - words.clientWidth, inside: box.left >= 0 && box.right <= document.documentElement.clientWidth };
});

/**
 * Both pages' link traces (packages/core/src/linkTrace.ts), from their start and across a reload: with them, why each
 * side's call ended (`call-end`). Kept with the report of a test that fails: a run found the connected call gone before
 * the notice, and its Playwright trace, wiped by a later run, said nothing of why.
 */
const linkLines: string[] = [];
const traced = { beforeOpen: async (context: BrowserContext) => { await context.addInitScript(() => { (globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace = true; }); } };
const keepLinkTrace = (peer: Peer) => peer.page.on("console", (message) => {
  const text = message.text();
  if (text.startsWith("[ghostly:link] ")) linkLines.push(`${peer.name} ${text.slice(15)}`);
});
test.afterEach(async ({}, testInfo) => {
  if (linkLines.length && testInfo.status !== testInfo.expectedStatus) await testInfo.attach("link trace", { body: linkLines.join("\n"), contentType: "text/plain" });
  linkLines.length = 0;
});

/**
 * On a 320 px phone a call's notices were cut to one line: "Fake Audio Input 1 desconectado. Usand…" lost what the call
 * uses now (98 px of it), and "Contacto · … está compartiendo su p…" what is shared. They wrap onto another line now.
 */
test("on a 320 px phone a call's device and screen-share notices show their whole sentence", { tag: ["@feature:calls.devices", "@feature:calls.screen-share", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  const alice = await peer("alice", traced);
  keepLinkTrace(alice);
  const bob = await peer("bob", { mobile: true, viewport: { width: 320, height: 568 }, ...traced });
  keepLinkTrace(bob);
  await link(alice, bob);
  await connect(alice, bob);
  await bob.page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "es" }));
  });
  await bob.page.reload();
  await expect(bob.page.locator("html")).toHaveAttribute("lang", /^es/);
  await expect(bob.page.getByTestId("call-audio")).toBeEnabled({ timeout: 30_000 });
  await bob.page.getByTestId("call-audio").click();
  await alice.page.getByTitle("Accept audio call").click();
  await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");

  const first = await bob.page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === "audioinput" && d.label === "Fake Audio Input 1")!.deviceId);
  await bob.page.getByTestId("call-devices").click();
  await bob.page.locator(`[data-testid=call-device-audioinput][data-device-id="${first}"]`).click();
  await expect(bob.page.getByTestId("call-devices-menu")).toHaveCount(0);
  const notice = bob.page.getByTestId("call-device-notice");
  await unplug(bob, first);
  await expect(notice).toHaveAttribute("data-type", "lost");
  expect(await wholeText(notice)).toEqual({ cut: 0, inside: true });
  await unplug(bob, null);
  await expect(notice).toHaveAttribute("data-type", "back");
  expect(await wholeText(notice)).toEqual({ cut: 0, inside: true });
  await notice.getByRole("button", { name: "Cerrar" }).click();

  await alice.page.getByTestId("share-screen").click();
  const sharing = bob.page.getByTestId("call-sharing");
  await expect(sharing).toHaveText(/está compartiendo su pantalla$/);
  expect(await wholeText(sharing)).toEqual({ cut: 0, inside: true });
  await bob.page.getByTestId("call-hang-up").click();
  await expect(alice.page.getByTestId("call-status")).toHaveCount(0);
});

/**
 * Your sharing notice's two parts, the sentence and whether the screen's sound goes ("· Compartilhando o som"), by
 * their lines of text: where the sound part's first line is against the sentence's last, and which parts are cut.
 */
const sharingParts = (page: Page) => page.getByTestId("call-sharing").evaluate((notice) => {
  const sound = notice.querySelector("[data-testid=call-sharing-sound]")!;
  const lines = (node: Node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].filter((r) => r.width > 0);
  };
  // The sentence's own text, whether the sound part is beside it or inside its words.
  const sentenceLines = lines(notice.querySelector(".call-notice-words")!.firstChild!), soundLines = lines(sound);
  return {
    // A line of the sound part above the sentence's last one: the two stand side by side, not one after the other.
    beside: soundLines[0].top < sentenceLines[sentenceLines.length - 1].top - 1,
    cut: [...notice.querySelectorAll<HTMLElement>(".call-notice-words, [data-testid=call-sharing-sound]")]
      .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
  };
});

/**
 * "Você está compartilhando sua tela · Compartilhando o som": the sound part was a column of its own beside the
 * sentence in a narrow window, its middle dot alone on the first line, and in the small window each part was cut on its
 * own ("Você está… · C…"). It follows the sentence now, and the small window cuts the one line once.
 */
test("in a narrow window your sharing notice reads as one sentence with its sound, cut once in the small window", { tag: ["@feature:calls.screen-share", "@feature:calls.mini-window", "@feature:app.i18n"] }, async ({ peer }) => {
  const alice = await peer("alice", { viewport: { width: 375, height: 740 } });
  const bob = await peer("bob");
  await link(alice, bob);
  await connect(alice, bob);
  await alice.page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "pt" }));
  });
  await alice.page.reload();
  await expect(alice.page.locator("html")).toHaveAttribute("lang", /^pt/);
  await expect(alice.page.getByTestId("call-audio")).toBeEnabled({ timeout: 30_000 });
  await alice.page.getByTestId("call-audio").click();
  await bob.page.getByTitle("Accept audio call").click();
  await expect(alice.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");
  await alice.page.getByTestId("share-screen").click();
  await expect(alice.page.getByTestId("call-sharing-sound")).toBeVisible();
  expect(await sharingParts(alice.page)).toEqual({ beside: false, cut: [] });

  await alice.page.getByTestId("call-minimize").click();
  await expect(alice.page.getByTestId("call-window")).toHaveAttribute("data-mini", "true");
  await expect.poll(async () => (await sharingParts(alice.page)).cut.length).toBe(1);
  await alice.page.getByTestId("call-hang-up").click();
  await expect(bob.page.getByTestId("call-status")).toHaveCount(0);
});

test("on a phone the notice that the contact shares their screen is clear of your own picture",{ tag: ["@feature:calls.video", "@feature:calls.screen-share", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const alice = await peer("alice");
  const bob = await peer("bob", { mobile: true, viewport: { width: 375, height: 667 } });
  await link(alice, bob);
  await connect(alice, bob);
  await alice.page.getByTestId("call-video").click();
  await bob.page.getByTitle("Accept video call").click();
  await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");
  await alice.page.getByTestId("share-screen").click();
  const notice = bob.page.getByTestId("call-sharing");
  await expect(notice).toHaveText(/is sharing their screen$/);
  // Both started at 64 px down, the notice centred and your picture at the right: its end was under the picture.
  const self = (await bob.page.getByTestId("call-self-view").boundingBox())!;
  const box = (await notice.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(self.y + self.height);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  // Your picture dragged down over it: the notice is still drawn on top, end to end.
  await bob.page.mouse.move(self.x + self.width / 2, self.y + self.height / 2);
  await bob.page.mouse.down();
  await bob.page.mouse.move(self.x + self.width / 2, box.y + box.height / 2, { steps: 8 });
  await bob.page.mouse.up();
  const moved = (await bob.page.getByTestId("call-self-view").boundingBox())!;
  expect(moved.y).toBeLessThan(box.y + box.height);
  expect(moved.y + moved.height).toBeGreaterThan(box.y);
  const onTop = (x: number) => notice.evaluate((el, at) => el.contains(document.elementFromPoint(at.x, at.y)), { x, y: box.y + box.height / 2 });
  expect([await onTop(box.x + 12), await onTop(box.x + box.width - 12)]).toEqual([true, true]);
  await bob.page.getByTestId("call-hang-up").click();
});

/**
 * A phone's small call window with the keyboard up (e2e/support/keyboard.ts: only the visual viewport gets shorter, as
 * on an iPhone). It stood where the whole screen had placed it: on its side (667×375, a 200 px keyboard, 175 px left)
 * over the message field's end and its Send, its End call behind the keyboard; upright (375×667, a 300 px keyboard,
 * 367 px left) wholly behind the keyboard, Mute and End call with it. On its side it is a one-line bar over the chat's
 * header now, and upright it stands above the field; it is back in its corner when the keyboard goes down.
 */
const KEYBOARD_SCREENS = [
  { name: "on its side", width: 667, height: 375, keyboard: 200, compact: true },
  { name: "upright", width: 375, height: 667, keyboard: 300, compact: false },
];
for (const screen of KEYBOARD_SCREENS) {
  test(`a phone ${screen.name} with the keyboard up: the small call window stays in what the keyboard leaves, clear of the message field`, { tag: ["@feature:calls.mini-window", "@feature:app.mobile-layout"] }, async ({ peer }, testInfo) => {
    const alice = await peer("alice");
    const bob = await peer("bob", { mobile: true, viewport: { width: screen.width, height: screen.height } });
    await iosKeyboard(bob.page);
    await expect(bob.page.getByTitle("New Chat")).toBeVisible();
    await link(alice, bob);
    await connect(alice, bob);
    await alice.page.getByTestId("call-audio").click();
    await bob.page.getByTitle("Accept audio call").click();
    await expect(bob.page.getByTestId("call-status")).toHaveAttribute("data-state", "connected");
    await bob.page.getByTestId("call-minimize").click();
    const small = bob.page.getByTestId("call-window");
    await expect(small).toHaveAttribute("data-mini", "true");
    const before = (await small.boundingBox())!;
    await bob.page.screenshot({ path: testInfo.outputPath(`small-window-keyboard-${screen.width}-before.png`) });

    const field = bob.page.locator(".composer-textarea");
    await field.focus();
    await keyboard(bob.page, screen.keyboard);
    await expect(bob.page.locator("html")).toHaveAttribute("data-keyboard", "true");
    if (screen.compact) await expect(small).toHaveAttribute("data-compact", "true");
    else await expect(small).not.toHaveAttribute("data-compact");
    await bob.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await bob.page.screenshot({ path: testInfo.outputPath(`small-window-keyboard-${screen.width}-up.png`) });

    const visible = screen.height - screen.keyboard;
    const box = (await small.boundingBox())!, composer = (await bob.page.locator("[data-composer]").boundingBox())!;
    expect(composer.y + composer.height, "the message field above the keyboard").toBeLessThanOrEqual(visible + 1);
    expect(box.y, "the call's top on screen").toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, "the call clear of the message field").toBeLessThanOrEqual(composer.y);
    if (screen.compact) expect(box.y + box.height, "the bar on the chat's header").toBeLessThanOrEqual(56);
    // A tap on the field, on Send (or voice), on Mute and on End call lands on each: none under the call or the keyboard.
    const reached = await bob.page.evaluate(([visible, selectors]) => selectors.filter((selector) => {
      const b = document.querySelector(selector)!.getBoundingClientRect();
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      return y < visible && !!document.elementFromPoint(x, y)?.closest(selector);
    }), [visible, [".composer-textarea", ".composer-send, [data-testid=voice-record]", "[data-testid=call-mute]", "[data-testid=call-hang-up]"]] as const);
    expect(reached).toEqual([".composer-textarea", ".composer-send, [data-testid=voice-record]", "[data-testid=call-mute]", "[data-testid=call-hang-up]"]);
    const tiny = (await smallTargets(bob.page, 44, "[data-testid=call-window] button")).map((t) => `${t.name} ${t.width}×${t.height} (${t.stops})`);
    expect(tiny, "the call's buttons under 44 × 44 px").toEqual([]);
    // The person is typing: the call takes no focus from the field.
    await expect(field).toBeFocused();
    await expect(small.getByRole("button", { name: "Mute" })).toBeVisible();
    await expect(small.getByRole("button", { name: "End call" })).toBeVisible();

    // Keyboard down: the small window again, in its corner.
    await keyboard(bob.page, 0);
    await field.blur();
    await expect(bob.page.locator("html")).toHaveAttribute("data-keyboard", "false");
    await expect(small).not.toHaveAttribute("data-compact");
    await expect.poll(async () => (await small.boundingBox())!).toEqual(before);
    await bob.page.screenshot({ path: testInfo.outputPath(`small-window-keyboard-${screen.width}-after.png`) });
    await bob.page.getByTestId("call-hang-up").click();
    await expect(alice.page.getByTestId("call-status")).toHaveCount(0);
  });
}
