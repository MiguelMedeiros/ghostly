import { connect, type Socket } from "node:net";
import type { Page } from "@playwright/test";
import { expect, test, type Peer } from "../support/fixtures";
import { HeadlessBot } from "../support/headless";

/**
 * A person on the web app and two bots on the headless Ghostly (packages/cli) in a private group's call with no call
 * node (WISP 603): Chromium's WebRTC against libdatachannel, one connection per pair, Opus. Who offers is decided by
 * the members' keys, so one bot is picked whose key sorts before the person's (the bot offers, with the apps' four
 * sections) and one whose key sorts after (the bot answers the app's offer). Each bot's "program" is this test, on its
 * call's audio socket: it must hear the tone the page sends, and the page must hear both programs' tones.
 */
test.describe.configure({ timeout: 8 * 60_000 });

const PAGE_HZ = 440, RATE = 48000;
const BOT_HZ = [700, 1300];

const groupChat = (peer: Peer) => peer.page.getByTestId("group-chat");
const callButton = (peer: Peer) => peer.page.getByTestId("p2p-group-call-join");
const faces = (peer: Peer) => peer.page.locator('[data-testid="group-call-tile"][data-kind="face"]');
const hearing = (peer: Peer): Promise<number> =>
  peer.page.getByTestId("group-call-audio").evaluateAll((els) => (els as HTMLAudioElement[]).filter((el) => el.srcObject && !el.paused).length);

/** The page's microphone is a tone, and every member's audio is kept where the test can measure it. */
async function tapCallAudio(page: Page, hz: number): Promise<void> {
  await page.evaluate((hz) => {
    const w = window as unknown as { __ctx: AudioContext; __remotes: MediaStreamTrack[] };
    w.__ctx = new AudioContext();
    w.__remotes = [];
    MediaDevices.prototype.getUserMedia = async function () {
      await w.__ctx.resume();
      const osc = w.__ctx.createOscillator();
      osc.frequency.value = hz;
      const gain = w.__ctx.createGain();
      gain.gain.value = 0.3;
      const out = w.__ctx.createMediaStreamDestination();
      osc.connect(gain).connect(out);
      osc.start();
      return out.stream;
    };
    const Native = window.RTCPeerConnection;
    const Tapped = function (this: unknown, config?: RTCConfiguration) {
      const pc = new Native(config);
      pc.addEventListener("track", (event) => { if (event.track.kind === "audio") w.__remotes.push(event.track); });
      return pc;
    } as unknown as typeof RTCPeerConnection;
    Tapped.prototype = Native.prototype;
    window.RTCPeerConnection = Tapped;
  }, hz);
}

/** How loud each of `tones` is in what the page hears from every member together, in dB, over about a second. */
async function pageHears(page: Page, tones: number[]): Promise<number[]> {
  return page.evaluate(async (tones) => {
    const w = window as unknown as { __ctx: AudioContext; __remotes: MediaStreamTrack[] };
    const live = w.__remotes.filter((track) => track.readyState === "live");
    if (!live.length) return tones.map(() => -200);
    const analyser = w.__ctx.createAnalyser();
    analyser.fftSize = 8192;
    for (const track of live) w.__ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    await new Promise((r) => setTimeout(r, 1200));
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    const width = w.__ctx.sampleRate / analyser.fftSize;
    return tones.map((hz) => { const at = Math.round(hz / width); return Math.max(bins[at - 1], bins[at], bins[at + 1]); });
  }, tones);
}

/** A bot's program on its call's audio socket: it writes a tone at real time, and keeps what it hears. */
async function program(path: string, hz: number): Promise<{ socket: Socket; heard: () => Buffer; stop(): void }> {
  const socket = connect(path);
  const chunks: Buffer[] = [];
  socket.on("data", (d: Buffer) => chunks.push(d));
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  let sample = 0;
  const timer = setInterval(() => {
    const frame = Buffer.alloc(1920);
    for (let i = 0; i < 960; i++) frame.writeInt16LE(Math.round(0.2 * 32767 * Math.sin((2 * Math.PI * hz * (sample + i)) / RATE)), i * 2);
    sample += 960;
    if (!socket.destroyed) socket.write(frame);
  }, 20);
  return { socket, heard: () => Buffer.concat(chunks), stop: () => { clearInterval(timer); socket.destroy(); } };
}

type Shown = { status?: string; members?: { key: string; me: boolean; online: boolean }[] };

test("a person on the web and two headless bots in a private group's call: the bot that offers and the bot that answers both connect, audio every way", { tag: ["@feature:headless.calls", "@feature:headless.web-interop", "@feature:calls.group.p2p"] }, async ({ peer, relay }) => {
  const url = await relay.listen();
  const spare: HeadlessBot[] = [];
  const bots: { before?: HeadlessBot; after?: HeadlessBot } = {};
  try {
    const person = await peer("person");
    await person.page.getByTestId("sidebar-new-more").click();
    await person.page.getByTestId("new-group").click();
    await person.page.getByTestId("new-group-name").fill("Voices");
    await person.page.getByTestId("new-group-kind-mesh").click();
    await person.page.getByTestId("new-group-create").click();
    const link = await person.page.getByTestId("group-share-dialog").getByTestId("group-link-url").inputValue();
    await person.page.getByTestId("group-share-done").click();
    await expect(groupChat(person)).toHaveAttribute("data-status", "active", { timeout: 180_000 });
    const joinLink = link.includes("#/join/") ? link.slice(link.indexOf("#/join/") + "#/join/".length) : link;

    // Bots join until one's key sorts before the person's and one's after: the first of each kind stays, the rest leave.
    let group = "", personKey = "";
    for (let i = 0; i < 10 && !(bots.before && bots.after); i++) {
      const bot = new HeadlessBot();
      spare.push(bot);
      await bot.start(url, `Bot ${i + 1}`);
      group = (await bot.run("group", "join", joinLink)).group as string;
      await expect.poll(async () => ((await bot.run("group", "show", group)) as Shown).status, { timeout: 240_000, intervals: [2_000] }).toBe("active");
      const members = ((await bot.run("group", "show", group)) as Shown).members!;
      const own = members.find((m) => m.me)!.key;
      // The person made the group: the member no bot of this test is.
      const botKeys = new Set<string>();
      for (const other of spare) botKeys.add((((await other.run("group", "show", group).catch(() => ({}))) as Shown).members ?? []).find((m) => m.me)?.key ?? "");
      personKey = members.find((m) => !botKeys.has(m.key))!.key;
      const side = own < personKey ? "before" : "after";
      if (bots[side]) { await bot.run("group", "leave", group, "--yes"); await bot.stop(); spare.splice(spare.indexOf(bot), 1); }
      else bots[side] = bot;
    }
    const before = bots.before!, after = bots.after!;
    expect(before && after, "a bot on each side of the person's key within ten tries").toBeTruthy();
    for (const bot of [before, after]) {
      await expect.poll(async () => { const m = ((await bot.run("group", "show", group)) as Shown).members ?? []; return m.length === 3 && m.every((x) => x.me || x.online); }, { timeout: 300_000, intervals: [3_000] }).toBe(true);
    }

    // The person starts the call: each bot's daemon says who came in, and the bot comes in.
    await tapCallAudio(person.page, PAGE_HZ);
    await callButton(person).click();
    await expect(person.page.getByTestId("group-call")).toBeVisible({ timeout: 30_000 });
    const programs = [];
    for (const [i, bot] of [before, after].entries()) {
      expect(await bot.event((e) => e.type === "group.call.joined" && e.member === personKey)).toMatchObject({ group });
      const joined = await bot.run("call", "join", group);
      expect(joined).toMatchObject({ group, audio: { rate: RATE, channels: 1, format: "s16le", frameMs: 20 } });
      programs.push(await program((joined.audio as { socket: string }).socket, BOT_HZ[i]));
    }

    // The person sees three in the call and hears the two bots, each over a connection of its own.
    await expect(faces(person)).toHaveCount(3, { timeout: 60_000 });
    await expect.poll(() => hearing(person), { timeout: 60_000 }).toBe(2);
    for (const bot of [before, after]) {
      await expect.poll(async () => ((await bot.run("call", "list")).groupCalls as { members: { state: string }[] }[])[0]?.members.filter((m) => m.state === "connected").length, { timeout: 60_000, intervals: [1_000] }).toBe(2);
    }
    // Each program hears the page's tone (the loudest below the other bot's, which is mixed in with it)...
    for (const [i, p] of programs.entries()) {
      await expect.poll(() => p.heard().length, { timeout: 30_000 }).toBeGreaterThan(1920 * 150);
      expect(Math.abs(dominantHzIn(p.heard().subarray(-1920 * 50), RATE, 300, 600) - PAGE_HZ), `bot ${i} hears the page`).toBeLessThanOrEqual(15);
    }
    // ...and the page hears both programs' tones.
    await expect.poll(async () => Math.min(...await pageHears(person.page, BOT_HZ)), { timeout: 30_000 }).toBeGreaterThan(-70);
    expect((await pageHears(person.page, [1900]))[0]).toBeLessThan(-70);

    // One bot leaves: the person sees two faces and hears one; the other bot goes on.
    await before.run("call", "hangup", group);
    await expect(faces(person)).toHaveCount(2, { timeout: 60_000 });
    await expect.poll(() => hearing(person), { timeout: 30_000 }).toBe(1);
    expect(await before.event((e) => e.type === "group.call.ended")).toMatchObject({ group, reason: "hangup" });
    // The person leaves: the bot that stayed is told.
    await person.page.getByTestId("group-call-leave").click();
    expect(await after.event((e) => e.type === "group.call.left" && e.member === personKey)).toMatchObject({ group });
    await after.run("call", "hangup");
    for (const p of programs) p.stop();
  } catch (error) {
    for (const bot of spare) await bot.attachLogs(test.info());
    throw error;
  } finally {
    await Promise.all(spare.map((bot) => bot.stop()));
  }
});

/** The loudest frequency between `from` and `to` Hz in s16le mono PCM (a DFT scan in 5 Hz steps). */
function dominantHzIn(pcm: Buffer, rate: number, from: number, to: number): number {
  const n = Math.floor(pcm.length / 2);
  let best = 0, bestHz = 0;
  for (let hz = from; hz <= to; hz += 5) {
    let re = 0, im = 0;
    const step = (2 * Math.PI * hz) / rate;
    for (let i = 0; i < n; i++) { const x = pcm.readInt16LE(i * 2); re += x * Math.cos(step * i); im -= x * Math.sin(step * i); }
    if (re * re + im * im > best) { best = re * re + im * im; bestHz = hz; }
  }
  return bestHz;
}
