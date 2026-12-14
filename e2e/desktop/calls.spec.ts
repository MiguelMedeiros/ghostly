import { test, expect } from "@playwright/test";
import { attachDesktopLogs, desktopHome, openDesktop } from "../support/desktop";
import { LocalRelay } from "../support/relay";
import { desktopNetwork } from "../matrix/desktop";
import { desktopPerson, type DesktopPerson } from "../matrix/people";

/**
 * Two Linux Desktops call each other, through the call window as a person uses it.
 *
 * WebKitGTK has no WebRTC (Ubuntu, Debian and Fedora build it without), so the call media runs in Rust:
 * webrtc-rs for the connection, GStreamer for the camera, the microphone and the codecs
 * (apps/desktop/src/native_call). The page drives it through apps/ui/src/desktop/nativeCalls.ts, which has the
 * RTCPeerConnection shape the call hook expects. Here both apps use it, with a test picture and a test tone
 * (GHOSTLY_FAKE_MEDIA, set by support/desktop.ts), and what they exchange is read back from Rust
 * (`native_call_stats`) and from the call window's own <video>.
 *
 * The pair first goes live on Iroh or HyperDHT, as in native-upgrade.spec.ts: calls ride a live session.
 * Interop with a browser's WebRTC is calls-interop.spec.ts.
 */

interface Stats {
  audioSent: number;
  videoSent: number;
  audioReceived: number;
  videoReceived: number;
  ice: string;
  muted: boolean;
}

/** What Rust says about the call in progress, or null when there is none. */
const stats = (p: DesktopPerson) => p.app.executeAsync<Stats | null>(`
  const done = arguments[arguments.length - 1];
  window.__TAURI_INTERNALS__.invoke("native_call_stats", {}).then(done, (error) => done({ error: String(error) }));`);

/** The call window's picture of the other side: its size, how far it has played, and whether it shows. */
const picture = (p: DesktopPerson) => p.app.execute<{ width: number; time: number; shown: boolean } | null>(`
  const video = document.querySelector('[data-testid="remote-video"]');
  return video ? { width: video.videoWidth, time: video.currentTime, shown: !video.classList.contains("hidden") } : null;`);

/**
 * Why a call window shows no picture, for a failure's report: the state of its <video> and of the stream it was
 * given, whether a second <video> given that same stream shows a picture within 5 s, and whether a third given a
 * canvas stream of its own does. A second one says the peer's pictures reach the page and the window's own player
 * never started; none says they stopped before it. A player that failed (`error` 4, `network` 3: WebKitGTK found the
 * stream "not supported") on a live track with frames coming is the engine's: the fresh canvas says whether this
 * page can play any canvas stream then, or only this one cannot. Twice it could not. A fourth films a canvas drawn in
 * memory (`willReadFrequently`), not on the GPU (`memory`): on the loop's Intel GPU WebKit's Skia GPU worker crashed in
 * Mesa, so a failure where only the memory canvas plays points at the GPU canvas. When none plays, WebKit's GStreamer
 * GL context was broken from the start: why the apps here run without the GL video sink (`webkitMediaEnv`).
 */
const noPicture = (p: DesktopPerson) => p.app.executeAsync<string>(`
  const done = arguments[arguments.length - 1];
  const video = document.querySelector('[data-testid="remote-video"]');
  const stream = video && video.srcObject;
  const state = (v) => ({ width: v.videoWidth, time: v.currentTime, ready: v.readyState, network: v.networkState, paused: v.paused, error: v.error && v.error.message, code: v.error && v.error.code });
  if (!stream) return done(JSON.stringify({ video: video && state(video), stream: null, hidden: document.hidden }));
  const tracks = stream.getTracks().map((t) => ({ kind: t.kind, state: t.readyState, muted: t.muted, enabled: t.enabled }));
  const player = (source) => {
    const v = document.createElement("video");
    v.muted = true;
    v.autoplay = true;
    v.playsInline = true;
    v.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none";
    document.body.append(v);
    v.srcObject = source;
    return v;
  };
  const second = player(stream);
  const filmed = (options) => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const g = canvas.getContext("2d", options);
    return { g, track: canvas.captureStream(15).getVideoTracks()[0] };
  };
  const gpu = filmed({});
  const cpu = filmed({ willReadFrequently: true });
  const third = player(new MediaStream([gpu.track]));
  const fourth = player(new MediaStream([cpu.track]));
  let n = 0;
  const drawing = setInterval(() => {
    for (const { g } of [gpu, cpu]) {
      g.fillStyle = "hsl(" + (n * 30) + " 70% 50%)";
      g.fillRect(0, 0, 64, 48);
    }
    n++;
  }, 66);
  setTimeout(() => {
    const seen = { video: state(video), tracks, second: state(second), fresh: state(third), memory: state(fourth), hidden: document.hidden };
    clearInterval(drawing);
    gpu.track.stop();
    cpu.track.stop();
    for (const v of [second, third, fourth]) {
      v.srcObject = null;
      v.remove();
    }
    done(JSON.stringify(seen));
  }, 5000);`);

/**
 * What each app and its WebKit processes wrote, by name: the driver's output, with GStreamer's errors and warnings
 * (`GST_DEBUG=2`) among it. A player WebKitGTK gave up on says only `code` 4 to the page; WebKit's own
 * `webkitmediaplayer` error and the element that failed are here. (Twice a window's every player, a fresh canvas
 * stream's too, failed so on a live track with frames coming, and no lab outside the loop made one fail that way.)
 */
const output = new Map<string, () => string>();

/** The peer's picture reaches the call window; when it does not, the report says what the window had instead. */
async function showsPicture(p: DesktopPerson, message: string): Promise<void> {
  try {
    await expect.poll(async () => (await picture(p))?.width ?? 0, { timeout: 30_000, message }).toBeGreaterThan(0);
  } catch (error) {
    test.info().annotations.push({ type: `${p.name}'s picture`, description: await noPicture(p).catch((failed) => String(failed)) });
    await test.info().attach(`${p.name}'s output`, { body: output.get(p.name)?.() || "(nothing)", contentType: "text/plain" });
    throw error;
  }
}

/** The call window's own camera (the self view): its size, how far it has played, and whether it is paused. */
const selfView = (p: DesktopPerson) => p.app.execute<{ width: number; time: number; paused: boolean; ready: number } | null>(`
  const video = document.querySelector('[data-testid="call-self-view"] video');
  return video ? { width: video.videoWidth, time: video.currentTime, paused: video.paused, ready: video.readyState } : null;`);

/** The self view plays: it has a picture, and its clock moves. */
async function selfViewPlays(p: DesktopPerson, when: string): Promise<void> {
  await expect.poll(async () => (await selfView(p))?.width ?? 0, { timeout: 30_000, message: `${p.name} sees their own camera ${when}` }).toBeGreaterThan(0);
  const before = (await selfView(p))!.time;
  await expect.poll(async () => (await selfView(p))!.time, { timeout: 15_000, message: `${p.name}'s own camera plays ${when}` }).toBeGreaterThan(before + 0.5);
}

/** Whether the ring of who is speaking is on an avatar of the call window: "true", "false", or null when it reads no level (or is not there). */
const speaking = (p: DesktopPerson, avatar: "call-peer-avatar" | "call-self-avatar") => p.app.execute<string | null>(`
  return document.querySelector('[data-testid="' + arguments[0] + '"]')?.getAttribute("data-speaking") ?? null;`, avatar);

/**
 * Why a ring is not on, for a failure's report. Each null `speaking` reads the same, and they are different faults: an
 * avatar not there (the window shows a picture in its place), one there with no `data-speaking` (its ring never read a
 * level: no level source, or a page out of sight), or a page whose timers stand still (the ring is read every 80 ms).
 * So: each avatar's marks, the peer's picture, the page's sight and focus, how many 80 ms ticks a second of this page
 * gives, the call window's text, and what Rust says of the call.
 */
const whySilent = (p: DesktopPerson) => p.app.executeAsync<string>(`
  const done = arguments[arguments.length - 1];
  const avatar = (id) => {
    const el = document.querySelector('[data-testid="' + id + '"]');
    return el && { speaking: el.getAttribute("data-speaking"), level: el.style.getPropertyValue("--voice-level"), muted: el.getAttribute("data-muted") };
  };
  const video = document.querySelector('[data-testid="remote-video"]');
  const seen = {
    peer: avatar("call-peer-avatar"),
    self: avatar("call-self-avatar"),
    picture: video && { shown: !video.classList.contains("hidden"), width: video.videoWidth },
    visibility: document.visibilityState,
    focused: document.hasFocus(),
    window: document.querySelector('[data-testid="call-window"]')?.innerText ?? null,
  };
  let ticks = 0;
  const timer = setInterval(() => ticks++, 80);
  setTimeout(() => {
    clearInterval(timer);
    seen.ticks = ticks;
    const said = (stats) => done(JSON.stringify({ ...seen, stats }));
    window.__TAURI_INTERNALS__.invoke("native_call_stats", {}).then(said, (error) => said(String(error)));
  }, 1000);`);

/** The ring of who is speaking is `on` on that avatar; when it is not, the report says what the window had instead. */
async function marksSpeaking(p: DesktopPerson, avatar: "call-peer-avatar" | "call-self-avatar", on: "true" | "false", message: string): Promise<void> {
  try {
    await expect.poll(() => speaking(p, avatar), { timeout: 30_000, message }).toBe(on);
  } catch (error) {
    test.info().annotations.push({ type: `${p.name}'s rings`, description: await whySilent(p).catch((failed) => String(failed)) });
    await test.info().attach(`${p.name}'s output`, { body: output.get(p.name)?.() || "(nothing)", contentType: "text/plain" });
    throw error;
  }
}

const callWindows = (p: DesktopPerson) =>p.app.execute<number>(`return document.querySelectorAll('[data-testid="call-window"]').length;`);

/** The call window's clock: the call is connected. No word boundary: WebKit's innerText runs the title into it. */
const connected = (p: DesktopPerson) => p.app.execute<boolean>(`
  return /\\d{1,2}:\\d{2}/.test(document.querySelector('[data-testid="call-window"]')?.innerText ?? "");`);

/** A button's state: off natively, or through `aria-disabled` (an off call button keeps its focus and its reason). */
const button = (p: DesktopPerson, selector: string) => p.app.execute<{ disabled: boolean; title: string | null } | null>(`
  const button = document.querySelector(arguments[0]);
  return button ? { disabled: button.disabled || button.getAttribute("aria-disabled") === "true", title: button.getAttribute("title") } : null;`, selector);

test("two Linux Desktops call each other: decline, then sound and pictures both ways, mute, camera off, hang up, a video call answered with voice, a voice call that marks who is speaking", {
  tag: ["@feature:calls.linux-native", "@feature:calls.paired", "@feature:calls.video", "@feature:calls.decline", "@feature:calls.audio", "@feature:calls.speaking"],
}, async () => {
  test.setTimeout(10 * 60_000);
  const relay = new LocalRelay();
  const network = await desktopNetwork(relay);
  const cleanup: (() => Promise<void> | void)[] = [() => relay.close(), () => network.close()];
  try {
    const open = async (name: string): Promise<DesktopPerson> => {
      const home = desktopHome(name);
      const env = { ...network.env, GST_DEBUG: "2", GST_DEBUG_NO_COLOR: "1" };
      const person = await desktopPerson(name, { home: home.dir, env, open: async () => {
        const session = await openDesktop({ profile: `matrix-${name}`, home: home.dir, env });
        output.set(name, session.output);
        return session;
      } });
      cleanup.push(async () => {
        // What each side's call looked like at the end, for a failure's report.
        const seen = await stats(person).catch((error) => String(error));
        const window = await person.app.execute<string>(`return document.querySelector('[data-testid="call-window"]')?.innerText ?? "(no call window)";`).catch(() => "");
        test.info().annotations.push({ type: `${name} at the end`, description: `${JSON.stringify(seen)} ${window}` });
        await person.stop();
        attachDesktopLogs(name, home.dir);
        home.remove();
      });
      return person;
    };
    const a = await open("ana");
    const b = await open("bia");
    for (const p of [a, b]) {
      // The premise: no WebRTC in this WebView, and calls anyway.
      expect(await p.app.execute<boolean>(`return typeof RTCPeerConnection !== "undefined";`), `${p.name} has no WebRTC`).toBe(false);
    }

    await a.press("New chat");
    await b.join(await a.copyInvite());
    for (const p of [a, b]) {
      await expect.poll(() => p.canWrite(), { timeout: 120_000, message: `${p.name}'s chat is open` }).toBe(true);
      p.chatHash = await p.hash();
    }
    for (const p of [a, b]) {
      await expect.poll(() => p.connection(), { timeout: 180_000, message: `${p.name} goes live on a native transport` })
        .toMatch(/Connected · (Iroh|HyperDHT)/);
    }
    // Both sides offer calls/1: the buttons are on.
    for (const p of [a, b]) {
      await expect.poll(() => button(p, '[data-testid="call-video"]'), { timeout: 60_000, message: `${p.name} can call` })
        .toEqual({ disabled: false, title: "Video call" });
    }

    // Declined: neither side is left on a call, and nothing is left running in Rust.
    await a.press("Audio call");
    await b.press("Decline");
    for (const p of [a, b]) {
      await expect.poll(() => callWindows(p), { timeout: 60_000, message: `${p.name} is off the call` }).toBe(0);
      await expect.poll(() => stats(p), { message: `${p.name}'s media stopped` }).toBeNull();
    }

    // A video call: both cameras on.
    await a.press("Video call");
    await b.press("Accept video call");
    for (const p of [a, b]) {
      await expect.poll(() => connected(p), { timeout: 60_000, message: `${p.name}'s call connects` }).toBe(true);
      await expect.poll(async () => {
        const s = await stats(p);
        return !!s && s.audioReceived > 50 && s.videoReceived > 10;
      }, { timeout: 60_000, message: `${p.name} hears and sees the other` }).toBe(true);
      // The picture reaches the call window, and moves.
      await showsPicture(p, `${p.name}'s window shows a picture`);
      const before = (await picture(p))!.time;
      await expect.poll(async () => (await picture(p))!.time, { message: `${p.name}'s picture plays` }).toBeGreaterThan(before);
      // And the caller's own camera, in the corner, from the start: no need to turn it off and on.
      await selfViewPlays(p, "from the start");
    }

    // Mute reaches the microphone in Rust, and back.
    await a.press("Mute");
    await expect.poll(async () => (await stats(a))?.muted, { message: "ana's microphone is muted" }).toBe(true);
    await a.press("Unmute");
    await expect.poll(async () => (await stats(a))?.muted, { message: "ana's microphone is back" }).toBe(false);

    // Camera off: ana stops sending pictures, and bia's window stops showing one.
    await a.press("Turn camera off");
    await expect.poll(async () => (await picture(b))?.shown, { timeout: 30_000, message: "bia no longer shows ana's picture" }).toBe(false);
    const sent = (await stats(a))!.videoSent;
    await new Promise((done) => setTimeout(done, 2_000));
    expect((await stats(a))!.videoSent - sent, "ana sends no pictures with the camera off").toBeLessThan(5);
    await a.press("Turn camera on");
    await expect.poll(async () => (await picture(b))?.shown, { timeout: 30_000, message: "bia shows ana's picture again" }).toBe(true);
    await selfViewPlays(a, "with the camera back on");

    // No screen to share on Linux yet: the button is there, off, and says why.
    for (const p of [a, b]) {
      expect(await button(p, '[data-testid="share-screen"]')).toEqual({ disabled: true, title: "Screen sharing is not available on Linux yet" });
    }

    // Hung up by bia: both windows close, and both sides' media stops.
    await b.press("End call");
    for (const p of [a, b]) {
      await expect.poll(() => callWindows(p), { timeout: 60_000, message: `${p.name}'s call window closes` }).toBe(0);
      await expect.poll(() => stats(p), { message: `${p.name}'s media stopped` }).toBeNull();
    }

    // A video call answered with voice only, as the Linux interop of 2026-09-29 did: bia still sees ana, and once
    // bia's camera comes on, ana sees bia, with no new offer.
    await a.press("Video call");
    await b.press("Accept audio call");
    await expect.poll(() => connected(b), { timeout: 60_000, message: "bia's call connects" }).toBe(true);
    await expect.poll(async () => (await stats(b))?.videoReceived ?? 0, { timeout: 60_000, message: "bia sees ana" }).toBeGreaterThan(10);
    await showsPicture(b, "bia's window shows ana");
    await b.press("Turn camera on");
    await expect.poll(async () => (await stats(a))?.videoReceived ?? 0, { timeout: 60_000, message: "ana sees bia" }).toBeGreaterThan(10);
    await showsPicture(a, "ana's window shows bia");
    await selfViewPlays(b, "once the camera is turned on in a voice answer");
    await a.press("End call");
    for (const p of [a, b]) {
      await expect.poll(() => callWindows(p), { timeout: 60_000, message: `${p.name}'s second call window closes` }).toBe(0);
    }

    // A voice call marks who is speaking. The page hears neither side here (the sound stays in Rust), so the rings
    // follow the levels Rust reads: the test tone both ways, on each side's own avatar and on the other's.
    await b.press("Audio call");
    await a.press("Accept audio call");
    for (const p of [a, b]) {
      await expect.poll(() => connected(p), { timeout: 60_000, message: `${p.name}'s voice call connects` }).toBe(true);
      await marksSpeaking(p, "call-peer-avatar", "true", `${p.name} sees the other speaking`);
      await marksSpeaking(p, "call-self-avatar", "true", `${p.name} sees their own voice`);
    }
    // Muted, ana's ring is gone on both sides; bia's goes on.
    await a.press("Mute");
    await expect.poll(() => speaking(a, "call-self-avatar"), { message: "ana's own ring is off while muted" }).toBeNull();
    await marksSpeaking(b, "call-peer-avatar", "false", "bia sees ana fall silent");
    expect(await speaking(a, "call-peer-avatar")).toBe("true");
    await a.press("Unmute");
    await marksSpeaking(b, "call-peer-avatar", "true", "bia sees ana speak again");
    await b.press("End call");
    for (const p of [a, b]) {
      await expect.poll(() => callWindows(p), { timeout: 60_000, message: `${p.name}'s voice call window closes` }).toBe(0);
    }
  } finally {
    for (const done of cleanup.reverse()) await done();
  }
});
