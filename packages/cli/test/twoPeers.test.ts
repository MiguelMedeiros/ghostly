import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RACE_DIRECT_MS, TYPING_REFRESH_MS } from "@ghostly/core";
import { connectDaemon } from "../src/client";
import { profilePaths } from "../src/profiles";
import { BIN, error, ghostly, home, hyperdhtTestnet, localRelay, ok, Running, testEnv } from "./support/cli";
import { dominantHz, tone, wavFile } from "./support/tone";
// covers: chat.paired.reconnect, headless.buttons, groups.edit, files.large.resend, files.large.request, headless.calls, headless.daemon, headless.chat, headless.events, headless.hooks, headless.groups, headless.one-shot, headless.cli, headless.files, headless.group-admin, headless.identities, headless.services, headless.typing, headless.reactions, headless.edit, headless.forward, chat.forward.files

/**
 * Two bots, each a `ghostly` daemon on its own profile, as a person would run them: a chat from an invite, live over
 * native HyperDHT, messages both ways, an echo bot on `listen --exec`, a community group with a mention, and a
 * one-shot command while the other side's daemon runs. Everything on loopback: a Pkarr relay in this process and a
 * HyperDHT testnet.
 */
let relays: { url: string; server: Server }[] = [];
let dht: { bootstrap: string; destroy(): Promise<void> };
const running: Running[] = [];
const alice = home("alice"), bob = home("bob");
const sockets: Record<string, string> = {};
/** Each profile's daemon, the last one started. */
const daemons: Record<string, Running> = {};
let env: NodeJS.ProcessEnv;
/** Both daemons' link traces (packages/core/src/linkTrace.ts), one JSON line a step: what a slow test prints. */
let trace = "";
const as = (dir: string, ...args: string[]) => ghostly(["--home", dir, ...args], { env });
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

async function startDaemon(dir: string): Promise<void> {
  const daemon = new Running(["--home", dir, "daemon"], env);
  running.push(daemon);
  daemons[dir] = daemon;
  sockets[dir] = (await daemon.waitFor((l) => l.daemon === "ready")).socket as string;
}

/**
 * What a failed test prints: each daemon (running, or how it ended, and the end of what it wrote on stderr), each
 * side's view of the chat, and both links' steps since the test started. On CI's ARM64 runner the pair once went off
 * live mid-file for six tests in a row, and Alice's daemon then ended by a signal at `daemon stop`, with nothing more
 * to tell a crash, a stalled daemon or a dropped link apart.
 */
async function whyFailed(since: number): Promise<string> {
  const daemon = (dir: string) => {
    const d = daemons[dir];
    if (!d) return "none";
    const state = d.child.exitCode !== null ? `exited ${d.child.exitCode}` : d.child.signalCode !== null ? `ended by ${d.child.signalCode}` : "running";
    return `${d.name}: ${state}\n${d.stderr.slice(-4000)}`;
  };
  const view = async (dir: string, chat: string) => {
    const shown = await as(dir, "chat", "show", chat);
    if (shown.code !== 0) return `exit ${shown.code}: ${shown.stdout}${shown.stderr}`;
    const { peer, live, transport, progress, wait, lastAttempt, history } = shown.json;
    return JSON.stringify({ peer, live, transport, progress, wait, lastAttempt, history });
  };
  let steps: string[] = [];
  try { steps = readFileSync(trace, "utf8").split("\n").filter((l) => l && (JSON.parse(l) as { t: number }).t >= since); } catch { /* no trace yet */ }
  return `[failed] daemons:\nalice ${daemon(alice)}\nbob ${daemon(bob)}\nalice ${await view(alice, "bob")}\nbob ${await view(bob, "alice")}\n`
    + `link steps since the test started (${steps.length}, the last 400):\n${steps.slice(-400).join("\n")}`;
}

/**
 * `listen` on `dir`'s daemon from its last event as of now: an event that comes while the process still starts is
 * replayed, not missed (a fixed pause before acting was too short on a busy CI runner).
 */
async function listenTo(dir: string, ...args: string[]): Promise<Running> {
  const since = (ok(await as(dir, "status")).events as { lastSeq: number }).lastSeq;
  const listener = new Running(["--home", dir, "listen", "--since", String(since), ...args], env);
  running.push(listener);
  return listener;
}

/**
 * `listenTo` for live-only events (`typing.*`: never journaled, so `--since` does not replay them), resolved once the
 * listener is subscribed: a message from `from` (on its `chat`) has reached it. The daemon replays and subscribes in
 * one step, so whatever comes after that line is heard. Before, a start sent while the listen still started was lost,
 * and the listener saw only the stop its 6 s fade made (CI, a busy runner).
 */
async function listenLive(dir: string, from: string, chat: string, ...args: string[]): Promise<Running> {
  const listener = await listenTo(dir, ...args, "--type", "message.received");
  const text = `listening ${randomBytes(4).toString("hex")}`;
  ok(await as(from, "send", chat, text, "--wait", "delivered"));
  await listener.waitFor((l) => l.type === "message.received" && (l.message as { text?: string }).text === text);
  return listener;
}

/** Waits until `dir`'s roster of `group` names a member `name` (names come over the edges, a moment after joining). */
async function waitForMember(dir: string, group: string, name: string): Promise<void> {
  const until = Date.now() + 120_000;
  let shown: Record<string, unknown> = {};
  while (Date.now() < until) {
    shown = ok(await as(dir, "group", "show", group));
    if ((shown.members as { name: string | null; me: boolean }[]).some((m) => !m.me && m.name === name)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  expect.fail(`${group} on ${dir} never named ${name}: ${JSON.stringify(shown)}`);
}

beforeAll(async () => {
  // Two relays, as a profile has by default (DEFAULT_RELAYS): each gives a daemon its own 30 requests a minute. On one,
  // a daemon in a community group had about 10 a minute left for a new mesh edge, whose offer and answer then missed
  // each other's fast polls and the edge never opened in 90 s.
  relays = await Promise.all([localRelay(), localRelay()]);
  dht = await hyperdhtTestnet();
  // Calls bind their media to loopback: on some machines (a VPN on a Mac) UDP to the machine's own LAN address is dropped.
  trace = process.env.GHOSTLY_LINK_TRACE ?? join(home("trace"), "link.jsonl");
  env = { GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap, GHOSTLY_PKARR_RELAYS: relays.map((r) => r.url).join(","), GHOSTLY_CALL_BIND: "127.0.0.1", GHOSTLY_LINK_TRACE: trace };
}, 30_000);

afterAll(async () => {
  await Promise.all(running.map((r) => r.stop()));
  await dht?.destroy();
  for (const relay of relays) relay.server.close();
}, 30_000);

beforeEach(({ onTestFailed }) => {
  const since = Date.now();
  onTestFailed(async () => console.log(await whyFailed(since)), 30_000);
});

describe("two headless peers", { timeout: 180_000 }, () => {
  let chatA = "", chatB = "";

  it("set up profiles offline, as one-shots", async () => {
    for (const [dir, name] of [[alice, "Alice bot"], [bob, "Bob"]] as const) {
      ok(await as(dir, "settings", "set", "relays", JSON.stringify(relays.map((r) => r.url))));
      expect(ok(await as(dir, "profile", "set", "--name", name))).toMatchObject({ name });
    }
    error(await as(alice, "chat", "show", "nobody"), "not_found", 3);
    error(await as(alice, "frobnicate"), "usage", 2);
  });

  it("pair from an invite and go live", async () => {
    for (const dir of [alice, bob]) await startDaemon(dir);
    error(await as(alice, "daemon"), "busy", 1);
    const invite = ok(await as(alice, "invite", "create", "--label", "bob"));
    expect(invite.invite).toMatch(/^ghostly1/);
    expect(invite.link).toBe(`https://ghostly.tools/#${invite.invite}`);
    chatA = invite.chat as string;
    // The code lets whoever reads it take the chat: only `invite create` and an asking with --show-secret print it.
    for (const args of [["chat", "list"], ["chat", "show", "bob"], ["chat", "rename", "bob", "bob"], ["engine", "getState"]]) expect((await as(alice, ...args)).stdout, args.join(" ")).not.toContain(invite.invite);
    expect(ok(await as(alice, "chat", "show", "bob"))).toMatchObject({ invite: "<hidden>" });
    expect(ok(await as(alice, "chat", "show", "bob", "--show-secret"))).toMatchObject({ invite: invite.invite });
    expect((ok(await as(alice, "chat", "list", "--show-secret")).chats as { invite: string }[])[0].invite).toBe(invite.invite);
    // The self-invite guard (WISP 801 Q9).
    error(await as(alice, "invite", "join", invite.invite as string), "refused", 1);
    chatB = ok(await as(bob, "invite", "join", invite.link as string, "--label", "alice")).chat as string;
    for (const [dir, chat] of [[alice, chatA], [bob, chatB]]) {
      expect(ok(await as(dir, "chat", "wait", chat, "--until", "live", "--timeout", "90"))).toMatchObject({ live: true, transport: expect.stringMatching(/^(webrtc|hyperdht)\/1$/) });
    }
    expect(ok(await as(bob, "chat", "show", "alice"))).toMatchObject({ id: chatB, peerName: "Alice bot", pairing: "ready" });
    // As the app's chat screen does: the joiner says it joined, the inviter answers, each once.
    const until = Date.now() + 30_000;
    let notices: string[] = [];
    while (Date.now() < until && notices.length < 2) {
      notices = (ok(await as(alice, "chat", "history", "bob")).messages as { text: string }[]).map((m) => m.text);
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(notices.sort()).toEqual(["👋 Alice bot joined", "👋 Bob joined"]);
    const events = ok(await as(alice, "events")).events as { type: string; name?: string }[];
    expect(events.filter((e) => e.type === "chat.joined").map((e) => e.name)).toEqual(["Bob"]);
    expect(events.filter((e) => e.type === "message.received")).toEqual([]);
  });

  it("a daemon that restarts is live with its contact again in seconds, stopped or killed (WISP 100, Back after a restart)", async () => {
    const live = async (dir: string, chat: string, seconds: number) =>
      ok(await as(dir, "chat", "wait", chat, "--until", "live", "--timeout", String(seconds)));
    // Early on, while the relays' request budget is whole (WebRTC signals through them), and over WebRTC: over HyperDHT
    // on this loopback testnet a restarted daemon's own dial does not reach its contact, while a bare HyperDHT node
    // restarted the same way does (followed up apart).
    const onWebrtc = async () => {
      for (const [dir, chat] of [[alice, "bob"], [bob, "alice"]]) {
        const until = Date.now() + 60_000;
        while (Date.now() < until && ok(await as(dir, "chat", "show", chat)).transport !== "webrtc/1") await new Promise((r) => setTimeout(r, 300));
        expect(ok(await as(dir, "chat", "show", chat))).toMatchObject({ live: true, transport: "webrtc/1" });
      }
    };
    ok(await as(alice, "chat", "transport", "bob", "webrtc"));
    await onWebrtc();
    const restartBob = async () => {
      await startDaemon(bob);
      return Date.now();
    };
    const bothWays = async (tag: string) => {
      expect(ok(await as(alice, "send", "bob", `↻ alice ${tag}`, "--wait", "delivered", "--timeout", "30"))).toMatchObject({ delivery: "delivered" });
      expect(ok(await as(bob, "send", "alice", `↻ bob ${tag}`, "--wait", "delivered", "--timeout", "30"))).toMatchObject({ delivery: "delivered" });
    };

    // Stopped: it says goodbye, and Alice's side is off live at once.
    ok(await as(bob, "daemon", "stop"));
    const offLive = Date.now() + 3_000;
    while (Date.now() < offLive && ok(await as(alice, "chat", "show", "bob")).live) await new Promise((r) => setTimeout(r, 100));
    expect(ok(await as(alice, "chat", "show", "bob")).live, "the goodbye ends the session at once").toBe(false);
    let started = Date.now();
    await restartBob();
    await live(bob, "alice", 10);
    await live(alice, "bob", 10);
    const afterStop = Date.now() - started;
    await bothWays("after a stop");

    // Killed: nothing said. Alice still holds the dead session; Bob's app, back, offers at once. Here over WebRTC, whose
    // Node build never says a connection went `disconnected`: Alice reads that offer at a live chat's pace, or the
    // relays' request budget holds her answer back until her answering attempt is over. Most runs are live in seconds.
    // With no answer after RACE_DIRECT_MS (8 s), Bob also dials the HyperDHT ranked after WebRTC, which takes over
    // Alice's held session: about a second, up to 14 s on a loaded machine. Before, the offer ran to its own attempt
    // timeout first (90 s, CONNECT_TIMEOUT_MS). Counted from Bob's daemon being up, when that offer starts.
    const killed = running.pop()!;
    const killedAt = Date.now();
    await new Promise((r) => { killed.child.once("exit", r); killed.child.kill("SIGKILL"); });
    started = await restartBob();
    const dial = 20_000;
    await live(bob, "alice", (RACE_DIRECT_MS + dial) / 1000 + 10);
    const afterKill = Date.now() - started;
    await bothWays("after a kill");
    console.log(`[restart] live again after a stop in ${afterStop} ms, after a kill in ${afterKill} ms`);
    // Most runs are live in about 2 s (the offer answered) or 9 s (the race's native dial). Slower than that, the way
    // there is printed: both sides' view of the chat and each step of both links since the kill (CI run 36699194267
    // took 34 s and said nothing more).
    if (afterKill > RACE_DIRECT_MS + 4_000) {
      const steps = readFileSync(trace, "utf8").split("\n").filter((l) => l && (JSON.parse(l) as { t: number }).t >= killedAt);
      const view = async (dir: string, chat: string) => {
        const { peer, live, transport, progress, wait, lastAttempt, history } = ok(await as(dir, "chat", "show", chat));
        return JSON.stringify({ peer, live, transport, progress, wait, lastAttempt, history });
      };
      console.log(`[restart] slow after a kill: killed at ${killedAt}, back at ${started}\nalice ${await view(alice, "bob")}\n`
        + `bob ${await view(bob, "alice")}\nlink steps since the kill:\n${steps.join("\n")}`);
    }
    expect(afterStop).toBeLessThan(10_000);
    expect(afterKill).toBeLessThan(RACE_DIRECT_MS + dial);
    // Back over the race's HyperDHT, the chat moves to the WebRTC chosen above once the dead session has retired
    // (SWITCH_RETIRE_MS, 3 s after). The next steps start from there, not from a move still to come.
    await onWebrtc();
  }, 240_000);

  it("move a chat to native HyperDHT when asked", async () => {
    // From WebRTC, on both sides. A side on the HyperDHT already (the restart step's race lands there) would read as
    // moved before any move, and the chat would then go to WebRTC and back under the next steps, a typing frame said
    // in between lost (CI run 37571224993).
    for (const [dir, chat] of [[alice, "bob"], [bob, "alice"]]) expect(ok(await as(dir, "chat", "show", chat))).toMatchObject({ live: true, transport: "webrtc/1" });
    const asked = Date.now();
    ok(await as(alice, "chat", "transport", "bob", "hyperdht"));
    for (const [dir, chat] of [[bob, "alice"], [alice, "bob"]]) {
      const until = Date.now() + 90_000;
      let shown: Record<string, unknown> = {};
      while (Date.now() < until) {
        shown = ok(await as(dir, "chat", "show", chat));
        if (shown.transport === "hyperdht/1") break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(shown).toMatchObject({ live: true, transport: "hyperdht/1" });
    }
    // Most runs move in about a second. Slower, both links' steps since the ask are printed: 36 CI runs of 270 took
    // about 28 s (a dial of the restarted contact that opened and carried nothing, then the 20 s retry) and said
    // nothing more (bug hunt r11h).
    const took = Date.now() - asked;
    if (took > 10_000) {
      const steps = readFileSync(trace, "utf8").split("\n").filter((l) => l && (JSON.parse(l) as { t: number }).t >= asked);
      console.log(`[hyperdht] moved in ${took} ms; link steps since the ask:\n${steps.join("\n")}`);
    }
  });

  it("carry messages both ways, with events a bot can act on", async () => {
    const listen = await listenTo(bob, "--type", "message.received");
    const sent = ok(await as(alice, "send", "bob", "hello", "bob", "--wait", "delivered"));
    expect(sent).toMatchObject({ chat: chatA, delivery: "delivered" });
    const event = await listen.waitFor((l) => l.type === "message.received");
    expect(event).toMatchObject({ chat: chatB, message: { text: "hello bob", from: "peer" } });
    expect(event.id).toBe(`message.received:${chatB}:${(event.message as { id: string }).id}`);
    // Text from stdin, and a message that starts with a dash after --.
    ok(await ghostly(["--home", alice, "send", "bob", "--wait", "delivered"], { env, input: "from stdin\n" }));
    ok(await as(alice, "send", "bob", "--wait", "delivered", "--", "-dash first"));
    error(await as(alice, "send", "bob", "-oops"), "usage", 2);
    error(await as(alice, "send", "bob", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"), "confirm", 5);
    await listen.waitFor((l) => (l.message as { text?: string } | undefined)?.text === "-dash first");
    const history = ok(await as(bob, "chat", "history", "alice")).messages as { text: string }[];
    // Notices, and the restart step's messages (↻), aside.
    expect(history.map((m) => m.text).filter((t) => !t.startsWith("👋") && !t.startsWith("↻"))).toEqual(["hello bob", "from stdin", "-dash first"]);
    await listen.stop();
  });

  // Neither bot made a wallet: the contact offers no way of paying, and that is what both commands say, not "update".
  it("pay or ask a contact that has no wallet: refused as no wallet yet, and the payment-bot example tells the person so", async () => {
    const noWallet = { reason: "contact_no_wallet" };
    expect(error(await as(alice, "chat", "pay", "bob", "5", "--network", "testnet"), "refused", 1)).toMatchObject({ details: noWallet, message: expect.stringContaining("Your contact has no wallet yet") });
    const asked = error(await as(alice, "chat", "request", "bob", "21"), "refused", 1);
    expect(asked).toMatchObject({ details: noWallet, message: expect.stringContaining("ghostly wallet create cashu") });
    expect(asked.message).not.toMatch(/updated/);
    const bot = spawn(process.execPath, [join(import.meta.dirname, "../examples/payment-bot.mjs")], { env: { ...process.env, GHOSTLY_SOCKET: sockets[alice] }, stdio: ["ignore", "pipe", "pipe"] });
    try {
      const listen = await listenTo(bob, "--type", "message.received");
      await new Promise((r) => setTimeout(r, 1000));
      ok(await as(bob, "send", "alice", "request 21", "--wait", "delivered"));
      const reply = await listen.waitFor((l) => l.type === "message.received");
      expect((reply.message as { text: string }).text).toBe("You have no wallet yet: make a Testnet Cashu wallet, then ask again.");
      await listen.stop();
    } finally {
      bot.kill();
    }
  });

  it("show the contact this side is typing, and its stream says when it started and stopped", async () => {
    const listen = await listenLive(bob, alice, "bob", "--type", "typing.started", "--type", "typing.stopped");
    expect(ok(await as(alice, "typing", "bob"))).toMatchObject({ chat: chatA, typing: true, live: true, sendTyping: true });
    expect(await listen.waitFor((l) => l.type === "typing.started")).toMatchObject({ chat: chatB });
    ok(await as(alice, "typing", "bob", "--stop"));
    expect(await listen.waitFor((l) => l.type === "typing.stopped")).toMatchObject({ chat: chatB });
    // A message ends it too, with no stop.
    const count = (type: string) => listen.lines.filter((l) => l.type === type).length;
    ok(await as(alice, "typing", "bob"));
    await expect.poll(() => count("typing.started"), { timeout: 30_000 }).toBe(2);
    ok(await as(alice, "send", "bob", "done typing", "--wait", "delivered"));
    await expect.poll(() => count("typing.stopped"), { timeout: 30_000 }).toBe(2);
    await listen.stop();
  });

  it("keep typing on with --for until the time is up, or a message ends it", async () => {
    const listen = await listenLive(bob, alice, "bob", "--type", "typing.");
    const count = (type: string) => listen.lines.filter((l) => l.type === type).length;
    // A single start fades after 6 s; --for 10 keeps it on past that.
    expect(ok(await as(alice, "typing", "bob", "--for", "10"))).toMatchObject({ typing: true, until: expect.any(Number) });
    await expect.poll(() => count("typing.started"), { timeout: 15_000 }).toBe(1);
    await new Promise((r) => setTimeout(r, 8000));
    expect(count("typing.stopped")).toBe(0);
    await expect.poll(() => count("typing.stopped"), { timeout: 15_000 }).toBe(1);
    ok(await as(alice, "typing", "bob", "--for", "60"));
    await expect.poll(() => count("typing.started"), { timeout: 15_000 }).toBe(2);
    ok(await as(alice, "send", "bob", "typed", "--wait", "delivered"));
    await expect.poll(() => count("typing.stopped"), { timeout: 5_000 }).toBe(2);
    await new Promise((r) => setTimeout(r, 7000));
    expect(count("typing.started")).toBe(2);
    await listen.stop();
  });

  it("show the contact a bot is thinking, with its status, and then recording", async () => {
    // chat.connection too: a failure then says whether the session went down in the window.
    const listen = await listenLive(bob, alice, "bob", "--type", "typing.started", "--type", "typing.stopped", "--type", "chat.connection");
    expect(ok(await as(alice, "typing", "bob", "--kind", "thinking", "--status", "Transcribing your audio…")))
      .toMatchObject({ chat: chatA, typing: true, kind: "thinking", status: "Transcribing your audio…", live: true });
    expect(await listen.waitFor((l) => l.type === "typing.started" && l.kind === "thinking"))
      .toMatchObject({ chat: chatB, kind: "thinking", status: "Transcribing your audio…" });
    // A new kind goes at once, not at the next refresh, and it is a start again on the contact's stream.
    ok(await as(alice, "typing", "bob", "--kind", "recording"));
    const recording = await listen.waitFor((l) => l.type === "typing.started" && l.kind === "recording");
    expect(recording).toMatchObject({ chat: chatB });
    expect(recording).not.toHaveProperty("status");
    ok(await as(alice, "typing", "bob", "--stop"));
    await listen.waitFor((l) => l.type === "typing.stopped");
    // --for keeps the kind and status it was given: past the contact's 6 s it is still thinking, never plain typing.
    // The window ends before the 15 s are up counted from the command, when the daemon's timer starts: counted from
    // when Bob saw the start (over HyperDHT here, 1.7 s later on an idle machine, more on a busy one) it took in the
    // stop that ends it.
    const before = listen.lines.length;
    const asked = Date.now();
    ok(await as(alice, "typing", "bob", "--kind", "thinking", "--status", "Working", "--for", "15"));
    await listen.waitFor((l) => l.type === "typing.started" && l.status === "Working");
    const seen = Date.now();
    await new Promise((r) => setTimeout(r, asked + 13_000 - Date.now()));
    expect(Date.now() - seen, "the window outlasts the contact's 6 s timeout").toBeGreaterThan(6_000);
    const window = listen.lines.slice(before), shown = JSON.stringify(window.map((l) => [l.type, l.kind, l.status, l.at]));
    const typing = window.filter((l) => l.type !== "chat.connection");
    // Every start is thinking with its status, and it is still on now.
    expect(typing.filter((l) => l.type === "typing.started").map((l) => [l.kind, l.status]), shown).toEqual(typing.filter((l) => l.type === "typing.started").map(() => ["thinking", "Working"]));
    expect(typing.at(-1)?.type, shown).toBe("typing.started");
    // It never went off for good: a runner stalled past the 6 s can take a refresh in just after the timeout ended
    // it, so a stop is allowed once, then only with the next start within a refresh.
    const stops = typing.flatMap((l, i) => l.type === "typing.stopped" ? [i] : []);
    expect(stops.length, shown).toBeLessThanOrEqual(1);
    for (const i of stops) expect((typing[i + 1].at as number) - (typing[i].at as number), shown).toBeLessThan(TYPING_REFRESH_MS);
    const ended = listen.lines.length;
    await listen.waitFor((l) => l.type === "typing.stopped" && listen.lines.indexOf(l) >= ended);
    // What the contact's app would not show is refused here, as a usage error that names the option.
    const refused = error(await as(alice, "typing", "bob", "--status", "see https://x.example"), "usage", 2);
    expect(refused.message).toBe("--status is plain text: no link or markup");
    await listen.stop();
  });

  it("hold a chat off its direct link: the contact does not redial, text still goes over the DHT, chat connect ends it", async () => {
    const held = ok(await as(alice, "chat", "disconnect", "bob", "--hold", "1"));
    expect(held.heldUntil).toBeGreaterThan(Date.now());
    await expect.poll(async () => ok(await as(bob, "chat", "show", "alice")).live, { timeout: 30_000 }).toBe(false);
    // Long enough for Bob's daemon to have dialed again if it would.
    await new Promise((r) => setTimeout(r, 10_000));
    expect(ok(await as(bob, "chat", "show", "alice"))).toMatchObject({ live: false });
    expect(ok(await as(alice, "chat", "show", "bob"))).toMatchObject({ live: false, heldUntil: held.heldUntil, deliveryMode: "dht" });
    expect(ok(await as(alice, "send", "bob", "over the dht", "--wait", "sent", "--timeout", "60"))).toMatchObject({ delivery: expect.stringMatching(/^(sent|delivered)$/) });
    ok(await as(alice, "chat", "connect", "bob"));
    expect(ok(await as(alice, "chat", "show", "bob"))).toMatchObject({ heldUntil: null });
    for (const [dir, chat] of [[alice, chatA], [bob, chatB]]) ok(await as(dir, "chat", "wait", chat, "--until", "live", "--timeout", "90"));
    const history = ok(await as(bob, "chat", "history", "alice", "--limit", "5")).messages as { text: string }[];
    expect(history.map((m) => m.text)).toContain("over the dht");
  });

  it("call by voice: auto-answer, audio both ways over the socket and `call pipe`, hang-up events", async () => {
    const listenA = await listenTo(alice, "--type", "call.");
    const listenB = await listenTo(bob, "--type", "call.");
    expect(ok(await as(alice, "status"))).toMatchObject({ calls: true });
    expect(ok(await as(alice, "call", "auto", "on", "--from", "bob", "--rate", "16000"))).toEqual({ autoAnswer: { on: true, from: [chatA], rate: 16000 } });
    const placed = ok(await as(bob, "call", "start", "alice")) as { call: string; audio: { socket: string } };
    expect(placed).toMatchObject({ chat: chatB, direction: "out", state: "ringing", audio: { rate: 48000, channels: 1, format: "s16le", frameMs: 20 } });
    expect(await listenA.waitFor((e) => e.type === "call.incoming")).toMatchObject({ chat: chatA, name: "bob", video: false, auto: true });
    const connected = await listenA.waitFor((e) => e.type === "call.connected");
    expect(connected).toMatchObject({ chat: chatA, direction: "in", audio: { rate: 16000 } });
    await listenB.waitFor((e) => e.type === "call.connected");

    // Bob's program on the socket; Alice's through `call pipe` (stdin to the call, the call to stdout).
    const bobHeard: Buffer[] = [];
    const program = connect(placed.audio.socket);
    program.on("data", (d: Buffer) => bobHeard.push(d));
    const pipe = spawn(process.execPath, [BIN, "--home", alice, "call", "pipe", "bob"], { env: testEnv(env), stdio: ["pipe", "pipe", "pipe"] });
    const aliceHeard: Buffer[] = [];
    pipe.stdout.on("data", (d: Buffer) => aliceHeard.push(d));
    await new Promise((r) => setTimeout(r, 500));
    program.write(tone(440, 48000, 2000));
    // A finite clip, as `ffmpeg -t 2 … | ghostly call pipe` gives it: the end of stdin must not end the pipe, which
    // goes on writing what Alice hears until the call ends.
    pipe.stdin.end(tone(660, 16000, 2000));
    await expect.poll(() => Buffer.concat(aliceHeard).length, { timeout: 20_000 }).toBeGreaterThan(640 * 80);
    await expect.poll(() => Buffer.concat(bobHeard).length, { timeout: 20_000 }).toBeGreaterThan(1920 * 80);
    const heardByAlice = Buffer.concat(aliceHeard), heardByBob = Buffer.concat(bobHeard);
    expect(dominantHz(heardByAlice.subarray(heardByAlice.length - 640 * 50), 16000)).toBeCloseTo(440, -1);
    expect(dominantHz(heardByBob.subarray(heardByBob.length - 1920 * 50), 48000)).toBeCloseTo(660, -1);
    expect(ok(await as(bob, "call", "list")).calls).toMatchObject([{ call: placed.call, state: "connected", stats: { programConnected: true } }]);
    expect(ok(await as(bob, "call", "flush"))).toMatchObject({ call: placed.call, flushedMs: expect.any(Number) });

    const pipeClosed = new Promise((r) => pipe.once("exit", r));
    ok(await as(bob, "call", "hangup"));
    expect(await listenA.waitFor((e) => e.type === "call.ended")).toMatchObject({ chat: chatA, reason: "remote-hangup", duration: expect.any(Number) });
    expect(await listenB.waitFor((e) => e.type === "call.ended")).toMatchObject({ chat: chatB, reason: "hangup" });
    await pipeClosed;
    program.destroy();
    error(await as(bob, "call", "hangup"), "not_found", 3);
    ok(await as(alice, "call", "auto", "off"));
    await listenA.stop();
    await listenB.stop();
  });

  it("`call pipe` whose reader goes away (`| head -c`, a player closed) leaves with exit 0, and the call goes on", async () => {
    const listenA = await listenTo(alice, "--type", "call.");
    ok(await as(alice, "call", "auto", "on", "--from", "bob"));
    try {
      const placed = ok(await as(bob, "call", "start", "alice")) as { call: string; audio: { socket: string } };
      await listenA.waitFor((e) => e.type === "call.connected");
      const program = connect(placed.audio.socket);
      program.write(tone(440, 48000, 3000));
      const pipe = spawn(process.execPath, [BIN, "--home", alice, "call", "pipe", "bob"], { env: testEnv(env), stdio: ["pipe", "pipe", "pipe"] });
      let said = "", read = 0;
      pipe.stderr.on("data", (d) => (said += d));
      // The reader takes a little and goes, as `head -c` does.
      pipe.stdout.on("data", (d: Buffer) => { read += d.length; if (read > 1920 * 10) pipe.stdout.destroy(); });
      const code = await new Promise((r) => pipe.once("exit", r));
      expect({ code, said }).toMatchObject({ code: 0, said: expect.not.stringContaining("EPIPE") });
      await expect.poll(async () => ok(await as(alice, "call", "list")).calls, { timeout: 10_000 }).toMatchObject([{ state: "connected", stats: { programConnected: false } }]);
      ok(await as(bob, "call", "hangup"));
      await listenA.waitFor((e) => e.type === "call.ended");
      program.destroy();
    } finally {
      ok(await as(alice, "call", "auto", "off"));
      await listenA.stop();
    }
  });

  // The README runs it beside `call auto on`: the daemon answers then, and the example takes the call once it connects.
  it.each([["answers", false], ["takes an auto-answered call", true]])("the call-echo example %s, greets with its WAV, and echoes the caller a second later", async (_, auto) => {
    if (auto) ok(await as(alice, "call", "auto", "on", "--from", "bob"));
    const wav = join(alice, "greeting.wav");
    writeFileSync(wav, wavFile(tone(300, 24000, 800), 24000));
    const example = spawn(process.execPath, [join(import.meta.dirname, "../examples/call-echo.mjs"), wav], { env: { ...process.env, GHOSTLY_SOCKET: sockets[alice] }, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    example.stdout.on("data", (d) => (said += d));
    example.stderr.on("data", (d) => (said += d));
    try {
      await new Promise((r) => setTimeout(r, 1000));
      const placed = ok(await as(bob, "call", "start", "alice")) as { call: string; audio: { socket: string } };
      const heard: Buffer[] = [];
      const program = connect(placed.audio.socket);
      program.on("data", (d: Buffer) => heard.push(d));
      await expect.poll(() => said, { timeout: 30_000 }).toContain("connected");
      // The greeting first (the WAV's 300 Hz, resampled to the call's 48 kHz).
      await expect.poll(() => Buffer.concat(heard).length, { timeout: 20_000 }).toBeGreaterThan(1920 * 30);
      const start = Buffer.concat(heard).length;
      program.write(tone(520, 48000, 1500));
      await expect.poll(() => Buffer.concat(heard).length, { timeout: 20_000 }).toBeGreaterThan(start + 1920 * 150);
      const all = Buffer.concat(heard);
      const greetingPart = all.subarray(1920 * 5, 1920 * 30);
      expect(dominantHz(greetingPart, 48000)).toBeCloseTo(300, -1);
      // The echo comes back about a second after the tone went: look where it must be by then.
      expect(dominantHz(all.subarray(start + 1920 * 100, start + 1920 * 140), 48000)).toBeCloseTo(520, -1);
      ok(await as(bob, "call", "hangup"));
      await expect.poll(() => said, { timeout: 20_000 }).toContain("ended: remote-hangup");
      expect(said).not.toContain("answer:");
      program.destroy();
    } finally {
      example.kill();
      if (auto) ok(await as(alice, "call", "auto", "off"));
    }
  });

  it("react to a message: the contact's stream says it, its history shows it, a new one replaces it, --remove takes it back", async () => {
    const listen = await listenTo(bob, "--type", "message.reaction");
    // Its own message: one an earlier test sent is not there when that test failed before sending it.
    const theirs = { id: ok(await as(alice, "send", "bob", "react to me", "--wait", "delivered")).messageId as string };
    expect(ok(await as(alice, "react", "bob", theirs.id, "👍"))).toMatchObject({ chat: chatA, messageId: theirs.id, emoji: "👍", removed: false });
    const event = await listen.waitFor((l) => l.type === "message.reaction");
    // Alice's own message: on Bob's side it is the contact's, reacted to by the contact.
    expect(event).toMatchObject({ chat: chatB, by: "peer", emoji: "👍", removed: false, mine: false });
    const shown = async () => (ok(await as(bob, "chat", "history", "alice")).messages as { id: string; text: string; reactions?: { by: string; emoji: string }[] }[]).find((m) => m.text === "react to me")!;
    expect((await shown()).reactions).toMatchObject([{ by: "peer", emoji: "👍" }]);
    ok(await as(alice, "react", "bob", theirs.id, "❤"));
    await listen.waitFor((l) => l.type === "message.reaction" && l.emoji === "❤️");
    ok(await as(alice, "react", "bob", theirs.id, "--remove"));
    await listen.waitFor((l) => l.type === "message.reaction" && l.removed === true);
    expect((await shown()).reactions).toBeUndefined();
    // A usage error before the daemon is asked (the API answers bad_request only to socket callers).
    error(await as(alice, "react", "bob", theirs.id, "not an emoji"), "usage", 2);
    error(await as(alice, "react", "bob", "no-such-message", "👍"), "not_found", 3);
    await listen.stop();
  });

  it("update a status in place: send it, edit it three times, the contact sees the last text and each edit once", async () => {
    const listen = await listenTo(bob, "--type", "message.edited");
    const id = ok(await as(alice, "send", "bob", "Working: 0 of 3", "--wait", "delivered")).messageId as string;
    expect(ok(await as(alice, "edit", "bob", id, "Working: 1 of 3", "--wait", "confirmed"))).toMatchObject({ chat: chatA, messageId: id, confirmed: true });
    expect(ok(await as(alice, "edit", "bob", id, "--text", "Working: 2 of 3", "--wait", "confirmed"))).toMatchObject({ edits: 2, confirmed: true });
    // From stdin, as a bot pipes it.
    expect(ok(await ghostly(["--home", alice, "edit", "bob", id, "--stdin", "--wait", "confirmed"], { env, input: "Done: 3 of 3\n" }))).toMatchObject({ edits: 3, confirmed: true });
    await expect.poll(() => listen.lines.length, { timeout: 30_000 }).toBe(3);
    expect(listen.lines.map((l) => [l.chat, l.edits, (l.message as { text: string }).text]))
      .toEqual([[chatB, 1, "Working: 1 of 3"], [chatB, 2, "Working: 2 of 3"], [chatB, 3, "Done: 3 of 3"]]);
    const last = (ok(await as(bob, "chat", "history", "alice")).messages as { text: string; edits?: number; editedAt?: number }[]).at(-1)!;
    expect(last).toMatchObject({ text: "Done: 3 of 3", edits: 3 });
    expect(last.editedAt).toBeGreaterThan(0);
    error(await as(alice, "edit", "bob", "nope", "anything"), "not_found", 3);
    error(await as(alice, "edit", "bob", id), "usage", 2);
    await new Promise((r) => setTimeout(r, 500));
    expect(listen.lines).toHaveLength(3);
    await listen.stop();
  });

  it("ask with buttons: the contact presses one, the bot's stream says button.pressed, button update closes them", async () => {
    const listen = await listenTo(alice, "--type", "button.pressed");
    const sent = ok(await as(alice, "send", "bob", "Want the $30 one? Reply yes or no", "--button", "yes:Yes", "--button", "no:No", "--style", "yes=primary", "--once", "--wait", "delivered"));
    expect(sent).toMatchObject({ chat: chatA, pressable: true, card: { kind: "buttons", buttons: [{ id: "yes", label: "Yes", style: "primary", once: true }, { id: "no", label: "No", once: true }] } });
    const id = sent.messageId as string;
    const theirs = (ok(await as(bob, "chat", "history", "alice")).messages as { id: string; card?: { id: string } }[]).find((m) => m.card?.id === sent.buttons)!;
    expect(theirs).toBeDefined();
    // The contact presses from its own CLI, as a tap in the app.
    expect(ok(await as(bob, "button", "press", "alice", theirs.id, "yes"))).toMatchObject({ chat: chatB, messageId: theirs.id, button: "yes", label: "Yes" });
    const event = await listen.waitFor((l) => l.type === "button.pressed");
    // `name` is the chat's name here (the invite's label); the name Bob gave himself is under `untrusted`.
    expect(event).toMatchObject({ chat: chatA, messageId: id, button: "yes", label: "Yes", by: chatA, name: "bob", untrusted: { name: "Bob" } });
    expect(event).not.toHaveProperty("inferred");
    const reply = (ok(await as(alice, "chat", "history", "bob")).messages as { id: string }[]).find((m) => m.id === event.replyId);
    expect(reply).toMatchObject({ text: "Yes", from: "peer", press: { messageId: id, button: "yes", label: "Yes" }, replyTo: { id, button: "yes", found: true } });
    expect(ok(await as(alice, "button", "update", "bob", id, "--chosen", "yes", "--close", "--wait", "confirmed"))).toMatchObject({ chat: chatA, messageId: id, confirmed: true, card: { chosen: "yes", closed: true } });
    await expect.poll(async () => (ok(await as(bob, "chat", "history", "alice")).messages as { id: string; card?: { closed?: boolean } }[]).find((m) => m.id === theirs.id)?.card?.closed, { timeout: 30_000 }).toBe(true);
    // Answered, and closed: the contact's engine presses no more.
    error(await as(bob, "button", "press", "alice", theirs.id, "no"), "refused", 1);
    await listen.stop();
  });

  it("send files: a small one taken at once, a large one only once accepted, saved byte for byte", async () => {
    const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const listen = await listenTo(bob, "--type", "file.", "--type", "message.received");
    const small = join(alice, "note.txt");
    writeFileSync(small, randomBytes(200_000));
    const sent = ok(await as(alice, "file", "send", "bob", small));
    const fileMessage = await listen.waitFor((e) => e.type === "message.received" && !!(e.message as { file?: unknown }).file);
    const incoming = (fileMessage.message as { file: { id: string; name: string; size: number } }).file;
    expect(incoming).toMatchObject({ name: "note.txt", size: 200_000 });
    // The file's events name its message and chat; file wait answers once it is all here.
    expect(await listen.waitFor((e) => e.type === "file.done" && e.file === incoming.id)).toMatchObject({ chat: chatB, messageId: (fileMessage.message as { id: string }).id });
    expect(ok(await as(bob, "file", "wait", incoming.id, "--timeout", "30"))).toMatchObject({ chat: chatB, file: incoming.id, state: "done", size: 200_000 });
    const saved = ok(await as(bob, "file", "save", incoming.id, "--dir", bob));
    expect(sha(saved.path as string)).toBe(sha(small));
    error(await as(bob, "file", "save", incoming.id, "--dir", bob), "confirm", 5);
    // A name of 124 characters but 364 bytes, over the 255 bytes Linux takes in one name: saved shortened, a text still.
    // An explicit path whose name is too long is a bad request naming it, not the engine's ENAMETOOLONG: one over 255
    // characters too, as macOS (APFS) counts 255 UTF-16 units and takes the 364 bytes above.
    const longName = `${"文".repeat(120)}.txt`;
    ok(await as(alice, "file", "send", "bob", small, "--name", longName));
    const longMessage = await listen.waitFor((e) => e.type === "message.received" && (e.message as { file?: { name: string } }).file?.name === longName);
    const longId = (longMessage.message as { file: { id: string } }).file.id;
    ok(await as(bob, "file", "wait", longId, "--timeout", "30"));
    const savedLong = ok(await as(bob, "file", "save", longId, "--dir", bob));
    const savedName = (savedLong.path as string).slice(bob.length + 1);
    expect(Buffer.byteLength(savedName)).toBeLessThanOrEqual(255);
    expect(savedName).toMatch(/^文+\.txt$/);
    expect(sha(savedLong.path as string)).toBe(sha(small));
    expect(error(await as(bob, "file", "save", longId, "--path", join(bob, `${"文".repeat(300)}.txt`)), "bad_request", 1).message).toMatch(/too long for this file system/);
    // A name that starts with a dash is saved with a _ first: in the folder it is a file to every tool, never an option.
    ok(await as(alice, "file", "send", "bob", small, "--name=-rf"));
    const dashMessage = await listen.waitFor((e) => e.type === "message.received" && (e.message as { file?: { name: string } }).file?.name === "-rf");
    const dashId = (dashMessage.message as { file: { id: string } }).file.id;
    ok(await as(bob, "file", "wait", dashId, "--timeout", "30"));
    expect(ok(await as(bob, "file", "save", dashId, "--dir", bob)).path).toBe(join(bob, "_-rf"));
    expect((sent.file as { size: number }).size).toBe(200_000);
    // Sending again or asking again: by the file's id alone, each only on its own side, and not for a file that arrived.
    expect(error(await as(alice, "file", "resend", (sent.file as { id: string }).id), "refused", 1).message).toBe("Nothing to send again: it arrived whole");
    expect(error(await as(bob, "file", "request", incoming.id), "refused", 1).message).toBe("Nothing to ask for: the file is all here");
    error(await as(bob, "file", "resend", incoming.id), "bad_request", 1);
    error(await as(bob, "file", "request", "nochat-in-nothing"), "not_found", 3);
    // Nor stopped, answered or resumed once it is all here: refused, not an echo of an action that does nothing.
    for (const action of ["cancel", "decline", "pause"]) expect(error(await as(bob, "file", action, incoming.id), "refused", 1).message).toBe("Nothing to stop: the file is all here");
    for (const action of ["accept", "resume"]) expect(error(await as(bob, "file", action, incoming.id), "refused", 1).message).toBe("Nothing to ask for: the file is all here");
    expect(error(await as(alice, "file", "cancel", (sent.file as { id: string }).id), "refused", 1).message).toBe("Nothing to stop: the file is all here");

    const large = join(alice, "big.bin");
    writeFileSync(large, randomBytes(26 * 1024 * 1024));
    ok(await as(alice, "file", "send", "bob", large));
    const offer = await listen.waitFor((e) => e.type === "file.offered", 90_000);
    // By the file's id alone (the two-argument form above still works), then saved as soon as it is all here.
    expect(offer).toMatchObject({ chat: chatB, messageId: expect.stringMatching(/^peer_/) });
    ok(await as(bob, "file", "accept", offer.file as string));
    const savedLarge = ok(await as(bob, "file", "save", offer.file as string, "--path", join(bob, "big-copy.bin"), "--wait", "--timeout", "120"));
    expect(savedLarge.size).toBe(26 * 1024 * 1024);
    expect(sha(join(bob, "big-copy.bin"))).toBe(sha(large));
    await listen.stop();

    // Started again: a file that arrived shows no transfer in the engine's state; its record still says it is done.
    ok(await as(bob, "daemon", "stop"));
    await startDaemon(bob);
    expect((ok(await as(bob, "engine", "getState")).transfers as Record<string, unknown>)[incoming.id]).toBeUndefined();
    const listed = ok(await as(bob, "file", "list", "alice")).files as { file: { id: string }; transfer: { state: string } | null }[];
    expect(listed.find((f) => f.file.id === incoming.id)?.transfer).toMatchObject({ state: "done", size: 200_000 });
    expect(error(await as(bob, "file", "request", incoming.id), "refused", 1).message).toBe("Nothing to ask for: the file is all here");
    expect(error(await as(bob, "file", "cancel", incoming.id), "refused", 1).message).toBe("Nothing to stop: the file is all here");
    ok(await as(bob, "chat", "wait", "alice", "--until", "live", "--timeout", "60"));
  });

  it("send files all at once, as a bot sends photos: each its own message on both sides", async () => {
    // Over the daemon's socket, every request written at once: many land in the same millisecond.
    const client = (await connectDaemon({ socket: sockets[alice]!, dir: profilePaths(alice, "default").dir }))!;
    const names = Array.from({ length: 20 }, (_, i) => `burst-${i}.txt`);
    try {
      const sent = await Promise.all(names.map((name) => {
        const path = join(alice, name);
        writeFileSync(path, `photo ${name}`);
        return client.call("file.send", { chat: "bob", path }) as Promise<{ file: { id: string } }>;
      }));
      expect(new Set(sent.map((s) => s.file.id)).size).toBe(names.length);
    } finally {
      client.close();
    }
    const burst = (dir: string, chat: string) => async () => ((ok(await as(dir, "file", "list", chat)).files as { file: { name: string }; transfer: { state: string } | null }[])
      .filter((f) => f.file.name.startsWith("burst-") && f.transfer?.state === "done").map((f) => f.file.name).sort());
    await expect.poll(burst(bob, "alice"), { timeout: 60_000, interval: 1000 }).toEqual([...names].sort());
    await expect.poll(burst(alice, "bob"), { timeout: 30_000, interval: 1000 }).toEqual([...names].sort());
  });

  it("send a voice note from a file: its length and waveform measured here, the contact sees the bars", async () => {
    const listen = await listenTo(bob, "--type", "message.received");
    const recording = join(import.meta.dirname, "../../../e2e/support/voice-fixtures/chromium.webm");
    const sent = await as(alice, "file", "send", "bob", recording, "--voice");
    expect(ok(sent)).toMatchObject({ file: { mime: "audio/webm", voice: true } });
    expect(sent.stderr).not.toMatch(/Sent without a waveform/);
    const message = await listen.waitFor((e) => e.type === "message.received" && !!(e.message as { file?: { voice?: unknown } }).file?.voice);
    const id = (message.message as { file: { id: string } }).file.id;
    // The event says it all: the length and the bars, beside the file's id.
    const onEvent = (message.message as { file: { voice: { duration: number; peaks: number[] } } }).file.voice;
    expect(onEvent.duration).toBeGreaterThan(1400);
    expect(onEvent.peaks).toHaveLength(64);
    const listed = (ok(await as(bob, "file", "list", "alice")).files as { file: { id: string; voice?: { duration: number; peaks: number[] } } }[]).find((f) => f.file.id === id);
    const voice = listed!.file.voice!;
    expect(voice.peaks).toHaveLength(64);
    expect(Math.max(...voice.peaks)).toBe(255);
    expect(Math.min(...voice.peaks)).toBeLessThan(128);
    expect(voice.duration).toBeGreaterThan(1400);
    expect(voice.duration).toBeLessThan(1800);
    await listen.stop();
    // Bob answers it with a voice note that quotes it (WISP 401 § Replies on a file): Alice's copy finds the original.
    const messageId = (message.message as { id: string }).id;
    error(await as(bob, "file", "send", "alice", recording, "--voice", "--reply", "peer_nothing"), "not_found", 3);
    ok(await as(bob, "file", "send", "alice", recording, "--voice", "--reply", messageId));
    type Row = { file?: { voice?: boolean }; replyTo?: { found: boolean; from: string | null }; from?: string; sender?: string };
    let answer: Row | undefined;
    await expect.poll(async () => {
      const rows = ok(await as(alice, "chat", "history", "bob", "--limit", "10")).messages as Row[];
      answer = rows.find((m) => m.file?.voice && m.replyTo);
      return answer?.replyTo?.found;
    }, { timeout: 60_000 }).toBe(true);
    expect(answer!.replyTo!.from).toBe("me");
    // Sound this side cannot measure (no ffmpeg for it): sent flat with a warning on stderr when the length is given,
    // refused when not. Bytes ffmpeg reads as no sound are not audio, length or not: sent, they would not play.
    // Its first byte is no sound's: random bytes that start FF Ex are an MP3 frame's to the sniffer (1 run in 2048), and
    // the MP3 decoder then measured a length and bars from them (310 times in 400), so no warning came.
    const noise = join(alice, "noise.m4a");
    const junk = randomBytes(4000);
    junk[0] = 0;
    writeFileSync(noise, junk);
    if (hasFfmpeg) {
      for (const length of [["1200"], []]) expect(error(await as(alice, "file", "send", "bob", noise, "--voice", ...length), "bad_request", 1).message).toMatch(/^noise\.m4a is not audio \(ffmpeg could not read it/);
    } else {
      const flat = await as(alice, "file", "send", "bob", noise, "--voice", "1200");
      expect(ok(flat)).toMatchObject({ file: { voice: true } });
      expect(flat.json.warning).toBeUndefined();
      expect(flat.stderr).toMatch(/^ghostly: Sent without a waveform: could not read the sound/m);
      expect(error(await as(alice, "file", "send", "bob", noise, "--voice"), "bad_request", 1).message).toMatch(/give its length as --voice <ms>/);
    }
    // A file this user may not read: refused, naming it (root reads anything, so only checked as another user).
    if (process.getuid?.() !== 0) {
      const locked = join(alice, "locked.bin");
      writeFileSync(locked, randomBytes(1000), { mode: 0o000 });
      expect(error(await as(alice, "file", "send", "bob", locked), "refused", 1).message).toBe(`Not allowed to write or read ${locked}`);
    }
  });

  it("prove an SSH key with ssh-keygen and show it to the contact, who checks it", async () => {
    const key = join(alice, "id_ed25519");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "bot", "-f", key]);
    const pub = readFileSync(`${key}.pub`, "utf8").trim();
    const started = ok(await as(alice, "identity", "add", "ssh", pub, "--signer", "ssh-keygen", "--days", "30"));
    expect(started).toMatchObject({ done: false, provider: "ssh", signer: "ssh-keygen" });
    expect(started.statement).toMatch(/^Ghostly identity proof v1: I control ssh:/);
    const signature = execFileSync("ssh-keygen", ["-Y", "sign", "-n", "ghostly", "-f", key], { input: started.statement as string }).toString();
    error(await ghostly(["--home", alice, "identity", "complete", started.draft as string, "--stdin"], { env, input: "not a signature" }), "bad_request", 1);
    // Nothing given: where to give it, not the API's "evidence is required"; piped without --stdin, read as a send's text.
    expect(error(await ghostly(["--home", alice, "identity", "complete", started.draft as string], { env, input: "" }), "usage", 2).message)
      .toBe(`Missing the output of the signing step (ssh-keygen): give it from a file (--evidence-file f) or on stdin (… | ghostly identity complete ${started.draft as string})`);
    const done = ok(await ghostly(["--home", alice, "identity", "complete", started.draft as string], { env, input: signature }));
    const proof = done.proof as { id: string; provider: string };
    expect(proof.provider).toBe("ssh");
    expect((ok(await as(alice, "identity", "list")).proofs as { id: string }[]).map((p) => p.id)).toContain(proof.id);

    const listen = await listenTo(bob, "--type", "identity.");
    ok(await as(alice, "identity", "share", "bob", proof.id));
    await listen.waitFor((e) => e.type === "identity.received" || e.type === "identity.status", 60_000);
    const until = Date.now() + 60_000;
    let seen: { received: { id: string; status: string }[] } = { received: [] };
    while (Date.now() < until) {
      seen = ok(await as(bob, "identity", "contact", "alice")) as typeof seen;
      if (seen.received.some((r) => r.id === proof.id && r.status === "verified")) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(seen.received.find((r) => r.id === proof.id)).toMatchObject({ status: "verified" });
    await listen.stop();
  });

  it("share a web app on this machine with the contact, who opens it on a port of its own", async () => {
    const app = createServer((request, response) => { response.writeHead(200, { "content-type": "text/plain" }); response.end(`hello from ${request.url}`); });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    try {
      error(await as(alice, "service", "add", "outside", "http://example.com"), "refused", 1);
      const added = ok(await as(alice, "service", "add", "notes", `http://127.0.0.1:${(app.address() as AddressInfo).port}`));
      const service = added.service as string;
      ok(await as(alice, "service", "share", service, "bob"));
      const until = Date.now() + 60_000;
      let peer: { services: { id: string }[] } = { services: [] };
      while (Date.now() < until) {
        peer = ok(await as(bob, "service", "peer", "alice")) as typeof peer;
        if (peer.services.some((s) => s.id === service)) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      expect(peer.services.map((s) => s.id)).toContain(service);
      const opened = ok(await as(bob, "service", "open", "alice", service));
      // As a browser: the link's host name (`<random>.localhost`, which Node's resolver may not know), its cookie, then the page.
      const link = new URL(opened.url as string);
      expect(link.hostname).toMatch(/^[0-9a-f]{32}\.localhost$/);
      const visit = (path: string, cookie?: string) => new Promise<{ status: number; cookie: string; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port: Number(link.port), path, headers: { host: link.host, ...(cookie ? { cookie } : {}) } }, (res) => {
          const parts: Buffer[] = [];
          res.on("data", (c: Buffer) => parts.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0], body: Buffer.concat(parts).toString() }));
        });
        req.on("error", reject);
        req.end();
      });
      expect((await visit("/docs?x=1")).status).toBe(404);
      const first = await visit(link.pathname);
      expect(first.status).toBe(303);
      const page = await visit("/docs?x=1", first.cookie);
      expect(page.status).toBe(200);
      expect(page.body).toBe("hello from /docs?x=1");
      ok(await as(bob, "service", "close", "alice", service));
      ok(await as(alice, "service", "share", service, "bob", "--off"));
    } finally { app.close(); }
  });

  it("answer from a hook: an echo bot on listen --exec", async () => {
    const script = join(bob, "echo.mjs");
    writeFileSync(script, `
      import { execFileSync, spawn } from "node:child_process";
      let input = ""; for await (const c of process.stdin) input += c;
      const event = JSON.parse(input);
      execFileSync(process.execPath, [${JSON.stringify(join(import.meta.dirname, "../dist/ghostly.mjs"))}, "--home", ${JSON.stringify(bob)}, "send", event.chat, "--", "echo: " + event.message.text]);
    `);
    const bot = await listenTo(bob, "--type", "message.received", "--exec", `"${process.execPath}" "${script}"`, "--cursor", join(bob, "cursor"));
    ok(await as(alice, "send", "bob", "ping", "--wait", "delivered"));
    const until = Date.now() + 60_000;
    let texts: string[] = [];
    while (Date.now() < until) {
      texts = (ok(await as(alice, "chat", "history", "bob", "--limit", "10")).messages as { text: string }[]).map((m) => m.text);
      if (texts.includes("echo: ping")) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(texts, bot.stderr).toContain("echo: ping");
    await bot.stop();
  });

  it("talk in a community group, with a mention", async () => {
    const created = ok(await as(alice, "group", "create", "Bot", "crew"));
    expect(created.link).toBeTruthy();
    const joined = ok(await as(bob, "group", "join", created.link as string));
    const until = Date.now() + 150_000;
    let group: Record<string, unknown> = {};
    while (Date.now() < until) {
      group = ok(await as(alice, "group", "show", created.group as string));
      if ((group.members as { name: string | null; me: boolean }[]).some((m) => !m.me && m.name)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const bobSide = ok(await as(bob, "group", "list"));
    expect((group.members as { name: string | null; me: boolean }[]).filter((m) => !m.me).map((m) => m.name), `Bob's side: ${JSON.stringify(bobSide)}`).toEqual(["Bob"]);
    // The entry link lets anyone join: printed only when asked for.
    expect(ok(await as(alice, "group", "show", "Bot crew"))).toMatchObject({ link: "<hidden>" });
    expect(ok(await as(alice, "group", "show", "Bot crew", "--show-secret"))).toMatchObject({ link: created.link });
    expect(JSON.stringify(ok(await as(alice, "group", "list")))).not.toContain(created.link as string);
    // Bob's roster names Alice before the message comes, so the stream can name her (the message has her key only).
    await waitForMember(bob, "Bot crew", "Alice bot");
    const listen = await listenTo(bob, "--type", "group.");
    const sent = ok(await as(alice, "group", "send", "Bot crew", "hey @Bob", "--mention", "Bob"));
    // `sent`: whether an edge took it already (it goes when one opens otherwise).
    expect(sent).toMatchObject({ group: created.group, messageId: expect.any(String), sent: expect.any(Boolean) });
    const event = await listen.waitFor((l) => l.type === "group.message", 60_000);
    expect(event).toMatchObject({ group: joined.group, message: { id: sent.messageId, text: "hey @Bob", mentioned: true, nick: "Alice bot", member: expect.any(String) } });
    // A reaction answers once an edge took it, as the message does: a group has no receipts.
    expect(ok(await as(bob, "group", "react", "Bot crew", sent.messageId as string, "👀", "--wait", "sent"))).toMatchObject({ sent: true, edges: expect.any(Number) });

    // The admin's tools: a picture everyone sees (only the admin sets it), a new link (the old one stops working),
    // a fresh secret. A picture that is not a JPEG is refused before the engine is asked.
    const fixtures = join(import.meta.dirname, "../../../e2e/support/avatar-fixtures");
    ok(await as(alice, "group", "picture", "Bot crew", join(fixtures, "avatar.jpg")));
    error(await as(bob, "group", "picture", "Bot crew", join(fixtures, "avatar.jpg")), "refused", 1);
    error(await as(alice, "group", "picture", "Bot crew", join(fixtures, "avatar.png")), "bad_request", 1);
    const reset = ok(await as(alice, "group", "link", "Bot crew", "--reset"));
    expect(reset.link).toBeTruthy();
    expect(reset.link).not.toBe(created.link);
    ok(await as(alice, "group", "rotate", "Bot crew"));
    const shown = Date.now() + 60_000;
    let seen: Record<string, unknown> = {};
    while (Date.now() < shown) {
      seen = ok(await as(bob, "group", "show", joined.group as string));
      if (seen.picture) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(seen.picture).toBe(true);
    ok(await as(alice, "profile", "picture", join(fixtures, "avatar.jpg")));
    const face = Date.now() + 60_000;
    let chat: Record<string, unknown> = {};
    while (Date.now() < face) {
      chat = ok(await as(bob, "chat", "show", "alice"));
      if (chat.peerPicture) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(chat.peerPicture).toBe(true);
    await listen.stop();
  });

  it("forward a text and a file on: each a new message that says it was forwarded, the file from the bytes here, byte for byte", async () => {
    const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const listen = await listenTo(alice, "--type", "message.received", "--type", "file.done");
    const text = ok(await as(bob, "send", "alice", "pass **this** on", "--wait", "delivered")).messageId as string;
    const picture = join(bob, "ghost.bin");
    writeFileSync(picture, randomBytes(120_000));
    ok(await as(bob, "file", "send", "alice", picture));
    const got = await listen.waitFor((e) => e.type === "message.received" && !!(e.message as { file?: unknown }).file);
    const fileMessage = got.message as { id: string; file: { id: string } };
    await listen.waitFor((e) => e.type === "file.done" && e.file === fileMessage.file.id);
    await listen.stop();
    const theirs = (ok(await as(alice, "chat", "history", "bob", "--limit", "20")).messages as { id: string; text: string; from: string }[]).find((m) => m.text === "pass **this** on" && m.from === "peer")!;
    expect(theirs).toBeTruthy();
    expect(text).toMatch(/^me_/);

    // Back into the chat: Bob's side reads two messages of Alice's, forwarded once, the Markdown source kept.
    const watch = await listenTo(bob, "--type", "message.received", "--type", "file.done");
    const forwarded = ok(await as(alice, "forward", "bob", theirs.id, fileMessage.id, "--to", "bob", "--wait", "sent"));
    expect(forwarded).toMatchObject({ from: chatA, results: [{ to: chatA, kind: "chat", messageIds: [expect.any(String), expect.any(String)], error: null }] });
    const again = await watch.waitFor((e) => e.type === "message.received" && !!(e.message as { file?: unknown }).file, 60_000);
    const copy = again.message as { id: string; forwarded?: number; file: { id: string; name: string } };
    expect(copy).toMatchObject({ forwarded: 1, file: { name: "ghost.bin" } });
    await watch.waitFor((e) => e.type === "file.done" && e.file === copy.file.id, 60_000);
    await watch.stop();
    const rows = ok(await as(bob, "chat", "history", "alice", "--limit", "5")).messages as { text: string; from: string; forwarded?: number }[];
    expect(rows.find((m) => m.from === "peer" && m.text === "pass **this** on")).toMatchObject({ forwarded: 1 });
    const saved = ok(await as(bob, "file", "save", copy.file.id, "--path", join(bob, "ghost-forwarded.bin")));
    expect(sha(saved.path as string)).toBe(sha(picture));

    // Into the group: the text goes, and the file as a new announcement of Alice's (WISP 503); a message not in the chat is not found.
    const inGroup = await listenTo(bob, "--type", "group.message");
    const toGroup = ok(await as(alice, "forward", "bob", theirs.id, "--to", "Bot crew", "--wait", "sent"));
    expect(toGroup).toMatchObject({ results: [{ kind: "group", error: null }] });
    // By its text: a message said in the group just before may still be arriving.
    expect(await inGroup.waitFor((e) => e.type === "group.message" && (e.message as { text?: string }).text === "pass **this** on", 60_000)).toMatchObject({ message: { forwarded: 1 } });
    await inGroup.stop();
    // Her own copy is its first holder: Bob's app fetches it from hers, the same bytes.
    const filesIn = await listenTo(bob, "--type", "group.message");
    expect(ok(await as(alice, "forward", "bob", fileMessage.id, "--to", "Bot crew", "--wait", "sent"))).toMatchObject({ results: [{ kind: "group", error: null }] });
    const filed = await filesIn.waitFor((e) => e.type === "group.message" && (e.message as { file?: { name?: string } }).file?.name === "ghost.bin", 60_000);
    await filesIn.stop();
    const inGroupFile = (filed.message as { file: { id: string } }).file.id;
    const fetched = ok(await as(bob, "file", "save", inGroupFile, "--path", join(bob, "ghost-in-group.bin"), "--wait", "--timeout", "120"));
    expect(sha(fetched.path as string)).toBe(sha(picture));
    error(await as(alice, "forward", "bob", "no-such-message", "--to", "bob"), "not_found", 3);
    error(await as(alice, "forward", "bob", theirs.id), "usage", 2);
  });

  it("talk in a private mesh group: the stream names the sender, and a reply names the id group send gave", async () => {
    ok(await as(alice, "group", "create", "Mesh crew", "--mesh"));
    ok(await as(alice, "group", "invite", "Mesh crew", "bob"));
    const invited = Date.now() + 60_000;
    let groups: { name: string; status: string | null }[] = [];
    while (Date.now() < invited) {
      groups = ok(await as(bob, "group", "list")).groups as typeof groups;
      if (groups.some((g) => g.name === "Mesh crew")) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(groups.find((g) => g.name === "Mesh crew"), JSON.stringify(groups)).toMatchObject({ status: "invited" });
    ok(await as(bob, "group", "accept", "Mesh crew"));
    await waitForMember(alice, "Mesh crew", "Bob");
    await waitForMember(bob, "Mesh crew", "Alice bot");
    const listen = await listenTo(bob, "--type", "group.message");
    const sent = ok(await as(alice, "group", "send", "Mesh crew", "status: building"));
    expect(sent.messageId).toEqual(expect.any(String));
    const event = await listen.waitFor((l) => (l.message as { text?: string } | undefined)?.text === "status: building", 90_000).catch(async (error: Error) => {
      // Which half failed: the message never reached Bob, or it did and the stream did not say so.
      throw new Error(`${error.message}\nBob's history: ${JSON.stringify(ok(await as(bob, "group", "history", "Mesh crew"))).slice(0, 2000)}`);
    });
    const aliceKey = (ok(await as(alice, "group", "show", "Mesh crew")).me as string);
    expect(event.message).toMatchObject({ id: sent.messageId, member: aliceKey, nick: "Alice bot" });
    const history = ok(await as(bob, "group", "history", "Mesh crew")).messages as { id: string; nick: string | null; member?: string }[];
    expect(history.find((m) => m.id === sent.messageId)).toMatchObject({ nick: "Alice bot", member: aliceKey });
    // The id is what a reply names.
    ok(await as(bob, "group", "send", "Mesh crew", "nice", "--reply", sent.messageId as string));
    const replied = Date.now() + 90_000;
    type Line = { text: string; replyTo?: { id: string; found: boolean } };
    let reply: Line | undefined;
    while (Date.now() < replied && !reply) {
      reply = (ok(await as(alice, "group", "history", "Mesh crew")).messages as Line[]).find((m) => m.text === "nice");
      if (!reply) await new Promise((r) => setTimeout(r, 1000));
    }
    expect(reply).toMatchObject({ replyTo: { id: sent.messageId, found: true } });
    await listen.stop();
  });

  it("update a group status in place: group send, group edit three times, the other member sees the last text and each edit once", async () => {
    const listen = await listenTo(bob, "--type", "group.message.edited");
    // --wait sent: back once Bob's edge took it (a group has no receipts).
    const sent = ok(await as(alice, "group", "send", "Mesh crew", "Deploy: 0 of 3", "--wait", "sent"));
    expect(sent.edges).toBeGreaterThanOrEqual(1);
    const id = sent.messageId as string;
    const shown = Date.now() + 90_000;
    while (Date.now() < shown && !(ok(await as(bob, "group", "history", "Mesh crew")).messages as { id: string }[]).some((m) => m.id === id)) await new Promise((r) => setTimeout(r, 1000));
    const first = ok(await as(alice, "group", "edit", "Mesh crew", id, "Deploy: 1 of 3", "--wait", "sent"));
    expect(first).toMatchObject({ messageId: id, edits: 1, sent: true });
    expect(first.edges).toBeGreaterThanOrEqual(1);
    expect(ok(await as(alice, "group", "edit", "Mesh crew", id, "--text", "Deploy: 2 of 3"))).toMatchObject({ edits: 2 });
    // From stdin, as a bot pipes it.
    expect(ok(await ghostly(["--home", alice, "group", "edit", "Mesh crew", id, "--stdin"], { env, input: "Deploy: done\n" }))).toMatchObject({ edits: 3 });
    const last = async () => (ok(await as(bob, "group", "history", "Mesh crew")).messages as { id: string; text: string; edits?: number }[]).find((m) => m.id === id);
    await expect.poll(async () => (await last())?.text, { timeout: 60_000 }).toBe("Deploy: done");
    expect(await last()).toMatchObject({ edits: 3 });
    // One event per edit Bob's side took, the last one with the final text; never a second message.
    await expect.poll(() => listen.lines.at(-1)?.edits, { timeout: 30_000 }).toBe(3);
    expect(listen.lines.every((l) => l.messageId === id)).toBe(true);
    expect((listen.lines.at(-1)!.message as { text: string }).text).toBe("Deploy: done");
    expect(new Set(listen.lines.map((l) => l.edits)).size).toBe(listen.lines.length);
    expect((ok(await as(bob, "group", "history", "Mesh crew")).messages as { text: string }[]).filter((m) => m.text.startsWith("Deploy"))).toHaveLength(1);
    // Only mine: Bob cannot edit Alice's message.
    error(await as(bob, "group", "edit", "Mesh crew", id, "mine now"), "refused", 1);
    await listen.stop();
  });

  it("send as a one-shot while the other side's daemon runs, and stop cleanly", async () => {
    const daemonA = running[0];
    ok(await as(alice, "daemon", "stop"));
    expect(await daemonA.exited()).toBe(0);
    expect(ok(await as(alice, "daemon", "status"))).toMatchObject({ running: false });
    expect((ok(await as(alice, "group", "list")).groups as unknown[]).length).toBeGreaterThanOrEqual(2);
    // A fresh process, in the two groups above: a one-shot for a chat leaves their sessions unstarted.
    // With them, their edges spent the relays' requests of the minute in seconds and the message waited for the next
    // minute (about 65 s on CI); without, it goes out in about 3 s. On this loopback testnet the fresh process's first
    // HyperDHT dial to Bob can hang until UDX gives up (13 s, twice at worst) before a later dial carries it: about 15 s
    // in 4 CI runs of 10. 40 s stays well under the minute's wait, and the timeout ends that wait sooner still.
    const started = Date.now();
    expect(ok(await as(alice, "send", "bob", "from a one-shot", "--wait", "delivered", "--timeout", "50"))).toMatchObject({ delivery: "delivered" });
    expect(Date.now() - started).toBeLessThan(40_000);
    const history = ok(await as(bob, "chat", "history", "alice", "--limit", "1")).messages as { text: string }[];
    expect(history.map((m) => m.text)).toEqual(["from a one-shot"]);
  });

  it("react and pin as one-shots: each stays until the contact confirmed it, and the contact shows it as the command ends", async () => {
    // Before, both answered in about a second and left with the reaction and the pin unsaid: Bob saw them only with
    // Alice's next one-shot send. Each is a fresh process, as the send above; the same 50 s for its first dial.
    const mine = (ok(await as(alice, "chat", "history", "bob", "--limit", "1")).messages as { id: string }[])[0]!;
    const theirs = (ok(await as(bob, "chat", "history", "alice", "--limit", "1")).messages as { id: string; text: string; reactions?: unknown }[])[0]!;
    expect(theirs.text).toBe("from a one-shot");
    expect(ok(await as(alice, "react", "bob", mine.id, "🎈", "--timeout", "50"))).toMatchObject({ messageId: mine.id, emoji: "🎈", confirmed: true });
    const reacted = (ok(await as(bob, "chat", "history", "alice", "--limit", "1")).messages as { reactions?: unknown }[])[0]!;
    expect(reacted.reactions).toMatchObject([{ by: "peer", emoji: "🎈" }]);
    expect(ok(await as(alice, "pin", "bob", mine.id, "--timeout", "50"))).toMatchObject({ messageId: mine.id, confirmed: true });
    expect(ok(await as(bob, "chat", "show", "alice")).pin).toMatchObject({ messageId: theirs.id, by: "peer" });
  });

  it("rename a private group as a one-shot: it stays until Bob's edge took the name, and Bob shows it as the command ends", async () => {
    // Before, it answered the new name at once, exit 0, and left before any edge was open: Bob kept "Mesh crew" until
    // Alice's next command that opened the group. A fresh process, as the send above. Its group edge's offer waits for
    // the relays' requests of the minute the one-shots above spent (44 s after three sends on zero): 120 s.
    const renamed = ok(await as(alice, "group", "rename", "Mesh crew", "Mesh crew, renamed", "--timeout", "120"));
    expect(renamed).toMatchObject({ name: "Mesh crew, renamed", sent: true });
    expect(renamed.edges).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => ok(await as(bob, "group", "show", renamed.id as string)).name, { timeout: 10_000 }).toBe("Mesh crew, renamed");
  });

  it("task send and task update as one-shots: each stays until it went out, and the contact has the card done as the update ends", async () => {
    // Before, the update answered `confirmed: false` in about a second and left with its edit unsaid: Bob's card said
    // running until a later one-shot stayed long enough. The send goes out first (`sent`: on the DHT floor its text
    // alone, the card once the chat is live). Each is a fresh process; the same 50 s for its first dial as above.
    expect(ok(await as(alice, "task", "send", "bob", "--id", "one-shot-task", "--title", "From a one-shot", "--timeout", "50"))).toMatchObject({ task: "one-shot-task", delivery: expect.stringMatching(/^(sent|delivered)$/) });
    expect(ok(await as(alice, "task", "update", "bob", "one-shot-task", "--status", "done", "--timeout", "50"))).toMatchObject({ task: "one-shot-task", confirmed: true });
    // Bob confirms the edit as he stores it: his history may say it a moment later. Alice's process is gone by now, so
    // nothing else carries it meanwhile.
    const card = async () => ((ok(await as(bob, "chat", "history", "alice", "--limit", "1")).messages as { from: string; card?: Record<string, unknown> }[])[0]!);
    let mine = await card();
    for (const until = Date.now() + 10_000; mine.card?.status !== "done" && Date.now() < until; mine = await card()) await new Promise((r) => setTimeout(r, 250));
    expect(mine).toMatchObject({ from: "peer", card: { kind: "task", id: "one-shot-task", title: "From a one-shot", status: "done" } });
  });

  it("file send as a one-shot stays until the contact has the whole file, saved byte for byte", async () => {
    // Before, it answered in about 0.3 s with the file staged and left with it unsent: Bob had no file, not even its
    // message, until a later command of Alice's stayed online long enough.
    const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const path = join(alice, "from-a-one-shot.bin");
    writeFileSync(path, randomBytes(2 * 1024 * 1024));
    expect(ok(await as(alice, "file", "send", "bob", path))).toMatchObject({ file: { name: "from-a-one-shot.bin", size: 2 * 1024 * 1024 } });
    // Alice's process is gone: nothing else carries the file. Bob stores the last bytes as Alice hears they arrived.
    const theirs = async () => (ok(await as(bob, "file", "list", "alice")).files as { file: { id: string; name: string }; transfer: { state: string } | null }[])
      .find((f) => f.file.name === "from-a-one-shot.bin");
    let file = await theirs();
    for (const until = Date.now() + 10_000; file?.transfer?.state !== "done" && Date.now() < until; file = await theirs()) await new Promise((r) => setTimeout(r, 250));
    expect(file?.transfer).toMatchObject({ state: "done" });
    const saved = ok(await as(bob, "file", "save", file!.file.id, "--path", join(bob, "from-a-one-shot.bin")));
    expect(sha(saved.path as string)).toBe(sha(path));
  });

  it("a chat paired before is paired while its contact is away: chat wait --until paired answers at once, as a one-shot or from a daemon", async () => {
    // Before, with the contact's daemon stopped and the pairing made in an earlier run, it waited its whole timeout and
    // answered `timeout` (exit 4): a bot's start-up guard failed for a chat whose texts go out over the DHT.
    for (const dir of [alice, bob]) {
      if (!ok(await as(dir, "daemon", "status")).running) continue;
      ok(await as(dir, "daemon", "stop"));
      expect(await daemons[dir].exited()).toBe(0);
    }
    const paired = async () => {
      const asked = Date.now();
      expect(ok(await as(alice, "chat", "wait", "bob", "--until", "paired", "--timeout", "10"))).toMatchObject({ id: chatA, live: false });
      expect(Date.now() - asked).toBeLessThan(5_000);
    };
    await paired();
    await startDaemon(alice);
    expect(ok(await as(alice, "chat", "show", "bob"))).toMatchObject({ live: false, pairing: "connecting" });
    await paired();
    // Live still means the contact is there now.
    error(await as(alice, "chat", "wait", "bob", "--until", "live", "--timeout", "2"), "timeout", 4);
  });
});
