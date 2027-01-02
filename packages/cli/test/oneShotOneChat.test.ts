import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chatOnly, groupFileOnly, newGroupOnly, oneChatOnly, oneGroupOnly, readsNoHistory } from "../src/main";
import { error, ghostly, home, hyperdhtTestnet, ok, Running } from "./support/cli";
// covers: headless.one-shot, headless.groups

/** Pkarr relays on loopback that keep one store between them: each keeps the key each request that came to it named. */
async function relays(count: number) {
  const packets = new Map<string, Buffer>();
  return Promise.all(Array.from({ length: count }, async () => {
    const relay = { url: "", requests: [] as string[], close: () => {} };
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (c: Buffer) => chunks.push(c));
      request.on("end", () => {
        const key = new URL(request.url ?? "/", "http://relay").pathname.slice(1);
        relay.requests.push(key);
        if (request.method === "PUT") {
          const body = Buffer.concat(chunks), known = packets.get(key);
          if (body.length >= 72 && (!known || body.readBigUInt64BE(64) >= known.readBigUInt64BE(64))) packets.set(key, body);
          response.writeHead(body.length >= 72 ? 204 : 400).end();
          return;
        }
        const packet = packets.get(key);
        response.writeHead(packet ? 200 : 404).end(packet);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    relay.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    relay.close = () => { server.closeAllConnections(); server.close(); };
    return relay;
  }));
}

/**
 * A one-shot about one 1:1 chat (`send`, `chat wait`, a bot's `task send`) or one that joins a chat (`invite join`) starts that chat only.
 * It started every saved chat: each put its records and its leave packet on the relays, and with 12 unused invites
 * saved one `send` took the relays' 30 requests a minute (60 on two). Bob's requests come to a relay of his own,
 * which shares its store with Carol's: only his are counted.
 *
 * What is counted is the keys the requests name: one chat's are 3 to 5, every saved chat's about 30. The requests
 * themselves grow with the time a one-shot takes (a chat that waits for its contact reads two keys every 2 s): a
 * `chat wait` that took 20 s on a busy core made 25, over the 24 it was held to.
 */
describe("a one-shot about one chat", { timeout: 180_000 }, () => {
  let bobRelay: Awaited<ReturnType<typeof relays>>[number], carolRelay: typeof bobRelay;
  let dht: Awaited<ReturnType<typeof hyperdhtTestnet>>;
  const bob = home("one-shot-one-chat-bob"), carol = home("one-shot-one-chat-carol");
  const running: Running[] = [];
  let bobEnv: NodeJS.ProcessEnv, carolEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    [bobRelay, carolRelay] = await relays(2);
    dht = await hyperdhtTestnet();
    bobEnv = { GHOSTLY_PKARR_RELAYS: bobRelay.url, GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap };
    carolEnv = { GHOSTLY_PKARR_RELAYS: carolRelay.url, GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap };
    // Twelve invites nobody took, made through Bob's daemon (it answers at once when the relays hold them back).
    const daemon = new Running(["--home", bob, "daemon"], bobEnv);
    running.push(daemon);
    await daemon.waitFor((l) => l.daemon === "ready");
    await Promise.all(Array.from({ length: 12 }, async (_, i) => ok(await ghostly(["--home", bob, "invite", "create", "--label", `unused${i}`], { env: bobEnv }))));
    ok(await ghostly(["--home", bob, "daemon", "stop"], { env: bobEnv }));
    await daemon.exited(20_000);
    const carolDaemon = new Running(["--home", carol, "daemon"], carolEnv);
    running.push(carolDaemon);
    await carolDaemon.waitFor((l) => l.daemon === "ready");
  }, 120_000);
  afterAll(async () => {
    await Promise.all(running.map((r) => r.stop()));
    await dht?.destroy();
    bobRelay?.close(); carolRelay?.close();
  }, 30_000);

  /** The keys Bob's relay requests named while `args` runs as a one-shot on his profile. */
  const counted = async (args: string[]) => {
    bobRelay.requests.length = 0;
    const result = await ghostly(["--home", bob, ...args], { env: bobEnv });
    return { result, keys: new Set(bobRelay.requests).size };
  };

  it("invite join starts the joined chat only, and send and chat wait the chat they name", async () => {
    const invite = ok(await ghostly(["--home", carol, "invite", "create", "--label", "bob"], { env: carolEnv }));
    const join = await counted(["invite", "join", invite.link as string, "--label", "carol"]);
    const wait = await counted(["chat", "wait", "carol", "--until", "live", "--timeout", "60"]);
    const send = await counted(["send", "carol", "hello from a one-shot"]);
    // A status card's chat may name a group, so the groups start for it; the saved 1:1 chats it does not name do not.
    const task = await counted(["task", "send", "carol", "--title", "A card from a one-shot", "--wait", "delivered", "--timeout", "60"]);
    // The chat named started: it paired, went live with Carol's daemon, and took the text.
    expect(ok(join.result)).toMatchObject({ paired: true });
    expect(ok(wait.result)).toMatchObject({ live: true });
    expect(ok(send.result)).toMatchObject({ chat: join.result.json.chat, delivery: expect.stringMatching(/^(sent|delivered)$/) });
    expect(ok(task.result)).toMatchObject({ chat: join.result.json.chat, delivery: "delivered" });
    // 13 chats started asked the relay about some 30 keys; the one chat named asks about 3 to 5.
    for (const [name, keys] of [["invite join", join.keys], ["chat wait", wait.keys], ["send", send.keys], ["task send", task.keys]] as const) {
      expect(keys, name).toBeLessThan(10);
    }
  });

  it("file wait and file save given a file's id alone start the chat it is of only", async () => {
    // The chat with Carol the test above joined: a file sent to it, then named by its id alone.
    const path = join(bob, "note.txt");
    writeFileSync(path, "a file for carol\n");
    const sent = ok(await ghostly(["--home", bob, "file", "send", "carol", path], { env: bobEnv })) as { file: { id: string } };
    const wait = await counted(["file", "wait", sent.file.id, "--timeout", "60"]);
    const save = await counted(["file", "save", sent.file.id, "--path", join(bob, "saved.txt")]);
    expect(ok(wait.result)).toMatchObject({ file: sent.file.id, state: "done" });
    expect(ok(save.result)).toMatchObject({ file: sent.file.id, size: 17 });
    // Read as about no chat, each started the 13 saved ones: some 30 keys.
    for (const [name, keys] of [["file wait", wait.keys], ["file save", save.keys]] as const) expect(keys, name).toBeLessThan(10);
  });

  it("file accept and file save --wait given a waiting offer's id alone take it over the chat they start", async () => {
    // Over 25 MiB, Carol's file waits for Bob's `file accept`. His daemon hears the offer, then stops.
    const bytes = Buffer.alloc(30 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) % 251;
    const path = join(carol, "large.bin");
    writeFileSync(path, bytes);
    const daemon = new Running(["--home", bob, "daemon"], bobEnv);
    running.push(daemon);
    await daemon.waitFor((l) => l.daemon === "ready");
    ok(await ghostly(["--home", carol, "file", "send", "bob", path, "--wait", "none"], { env: carolEnv }));
    let offered: string | undefined;
    for (const until = Date.now() + 60_000; !offered && Date.now() < until; await new Promise((r) => setTimeout(r, 500))) {
      const { files } = ok(await ghostly(["--home", bob, "file", "list", "carol"], { env: bobEnv })) as { files: { file: { id: string; size: number }; transfer: { waitingFor?: string } | null }[] };
      offered = files.find((f) => f.file.size === bytes.length && f.transfer?.waitingFor === "me")?.file.id;
    }
    expect(offered, "Bob's daemon heard the offer").toBeDefined();
    ok(await ghostly(["--home", bob, "daemon", "stop"], { env: bobEnv }));
    await daemon.exited(20_000);
    // The chat the id names must be started for both: with none, accept answered "No such file transfer" and the save
    // waited out its timeout.
    const accept = await counted(["file", "accept", offered!]);
    expect(ok(accept.result)).toMatchObject({ file: offered, action: "accept" });
    const saved = join(bob, "large.bin");
    const save = await counted(["file", "save", offered!, "--wait", "--timeout", "120", "--path", saved]);
    expect(ok(save.result)).toMatchObject({ file: offered, size: bytes.length });
    expect(readFileSync(saved).equals(bytes)).toBe(true);
    expect(accept.keys, "file accept").toBeLessThan(10);
  }, 240_000);

  it("starts every chat for a call that names none and makes none", () => {
    expect(oneChatOnly("invite.join", { invite: "ghostly1…" })).toBe(true);
    expect(oneChatOnly("invite.create", {})).toBe(true);
    expect(oneChatOnly("file.send", { chat: "carol", path: "a.txt" })).toBe(true);
    // A 1:1 chat's file named by its id alone is about that chat; a group's file goes over the groups' edges.
    for (const method of ["file.save", "file.wait", "file.action"]) {
      expect(oneChatOnly(method, { file: "chat1-in-abc" }), method).toBe(true);
      expect(chatOnly(method, { file: "chat1-out-abc" }), method).toBe(true);
      expect(chatOnly(method, { file: "group-g1-in-abc" }), method).toBe(false);
    }
    expect(oneChatOnly("usage.send", { all: true })).toBe(false);
    // A call whose chat may name a group leaves the other 1:1 chats unstarted too; its groups start (`chatOnly` is false).
    expect(oneChatOnly("task.send", { chat: "Sala" })).toBe(true);
    expect(oneChatOnly("chat.delete", { chat: "Crew", message: "mine:0:2", everyone: true })).toBe(true);
    expect(oneChatOnly("usage.send", { chat: "Sala" })).toBe(true);
    expect(oneChatOnly("group.send", { group: "Sala", chat: "carol" })).toBe(false);
    expect(oneChatOnly("chat.list", {})).toBe(false);
  });

  it("leaves every chat unstarted, its history unread, for a read that needs none", () => {
    for (const method of ["status", "profile.get", "settings.get", "status.get", "chat.list", "group.list", "group.get", "group.history",
      "call.list", "service.list", "identity.list", "x401.credential.list", "app.served", "wallet.list", "wallet.history", "payment.list",
      "identity.providers", "saved.list"]) expect(readsNoHistory(method), method).toBe(true);
    // `events` reads the event journal: its start read every 1:1 chat whole, 0.6 to 1.1 s instead of 0.42 s at 50,000 messages.
    expect(readsNoHistory("events.replay")).toBe(true);
    // `call auto` and `group auto` with or without on|off: what is kept in the profile, read or written. `--from` finds
    // its chats in the chat list, where an unstarted chat is too (autoSettingsOneShot.test.ts).
    for (const method of ["call.auto", "group.auto"]) {
      expect(readsNoHistory(method, {}), method).toBe(true);
      expect(readsNoHistory(method, { on: true, from: ["carol"] }), method).toBe(true);
      expect(readsNoHistory(method, { on: false }), method).toBe(true);
    }
    // The escrow engine reads its blocks from the store itself: the start read every 1:1 chat whole before it did. Not
    // `escrow status --refresh`, which goes online.
    for (const method of ["escrow.list", "escrow.market.list", "escrow.status"]) expect(readsNoHistory(method), method).toBe(true);
    expect(readsNoHistory("escrow.status", { refresh: true })).toBe(false);
    // A chat's own read restores the chat it names (`startNamedChats`); a read across chats may need what their histories say.
    for (const method of ["chat.history", "file.list", "chat.send"]) expect(readsNoHistory(method), method).toBe(false);
  });

  it("leaves every chat unstarted, its history unread, for a change kept here and a call only a daemon answers", () => {
    // What the profile keeps outside any chat (its status, x401 keys and credentials, a service, a draft, a served
    // app), and `call answer` and `call flush`, which a one-shot refuses whatever the chats say.
    for (const method of ["status.set", "status.clear", "x401.key.new", "x401.credential.add", "x401.credential.remove", "service.add",
      "identity.complete", "identity.cancel", "app.serve", "app.unserve", "call.answer", "call.flush"]) expect(readsNoHistory(method), method).toBe(true);
    // The wallet's own stores: an address, a Lightning card's name or default, a wallet removed. Each started every
    // chat and read its history: with 10 chats and 30,000 messages, 20 relay requests and 0.35 s more, a refusal too.
    for (const method of ["wallet.address", "lightning.rename", "lightning.default", "wallet.remove"]) expect(readsNoHistory(method), method).toBe(true);
    // A wallet made, a mint added, an invoice asked for, test coins, ecash taken, a payment: the wallet and its mint
    // only. Each started every chat: with 10 saved, 32 relay requests (oneShotBadShape.test.ts counts them).
    for (const method of ["wallet.create", "wallet.mint.add", "wallet.receive", "wallet.faucet", "wallet.redeem", "pay"]) expect(readsNoHistory(method), method).toBe(true);
    // A setting of this device only, which no contact hears of: each read every 1:1 chat whole first, with 30 chats and
    // 30,000 messages 0.54 s and 193 MB instead of 0.35 s and 145 MB. The name and the relays are the contacts' to hear.
    for (const key of ["sendTyping", "autoDownloads", "serveFiles", "daemonPresence", "escrowAutoApproveSats", "escrowOwnerChat", "escrowMainnetBeta"]) {
      expect(readsNoHistory("settings.set", { [key]: false, force: true }), key).toBe(true);
      expect(readsNoHistory("settings.set", { [key]: false, confirm: true, confirmReal: true }), key).toBe(true);
    }
    for (const key of ["nick", "relays"]) expect(readsNoHistory("settings.set", { [key]: "x" }), key).toBe(false);
    // A change about a message reads the chat it names (`startNamedChats`).
    for (const method of ["saved.add", "saved.remove", "chat.rename"]) expect(readsNoHistory(method), method).toBe(false);
  });
});

/**
 * A one-shot about one group that goes over its edges only (`group send`, `group edit`, `group react`, `group typing`)
 * leaves the saved 1:1 chats unstarted. It started them all: with 12 invites saved their publishes took the relay's
 * whole minute, the group's edge never came up behind them, and `group send --wait sent` and `group react` each timed
 * out after 60 s, exit 4, with nothing said. Nor does it start the edges of the other groups saved: with six more
 * groups shared with Erin, each put its records and read hers, and one `group send` asked the relay about three times
 * what the group alone does. Dave's requests come to a relay of his own, as Bob's above.
 *
 * Erin's daemon has no relay budget (`GHOSTLY_TEST_RELAY_REQUESTS_PER_MINUTE`): only Dave's requests are measured. With
 * it, her seven edges to Dave all watched him once his daemon stopped, their reads shared the watch share (2 in 10 s,
 * the key read longest ago first), and the edge the send's goodbye had just read read Dave's next offer last: the
 * `group react` waited 28 to 52 s for an edge on one busy core, and past its 60 s on CI (exit 4).
 *
 * Each side keeps a link trace (`GHOSTLY_LINK_TRACE`): a one-shot that fails prints both sides' steps since it started.
 * With Erin unbudgeted the react still timed out once on CI (Linux ARM64), and its log said only that no edge took it.
 */
describe("a one-shot about one group", { timeout: 300_000 }, () => {
  let daveRelay: Awaited<ReturnType<typeof relays>>[number], erinRelay: typeof daveRelay;
  let dht: Awaited<ReturnType<typeof hyperdhtTestnet>>;
  const dave = home("one-shot-one-group-dave"), erin = home("one-shot-one-group-erin");
  const running: Running[] = [];
  let daveEnv: NodeJS.ProcessEnv, erinEnv: NodeJS.ProcessEnv;
  let group = "";

  beforeAll(async () => {
    [daveRelay, erinRelay] = await relays(2);
    dht = await hyperdhtTestnet();
    daveEnv = { GHOSTLY_PKARR_RELAYS: daveRelay.url, GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap, GHOSTLY_LINK_TRACE: join(dave, "link-trace.jsonl") };
    erinEnv = { GHOSTLY_PKARR_RELAYS: erinRelay.url, GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap, GHOSTLY_TEST_RELAY_REQUESTS_PER_MINUTE: "Infinity",
      GHOSTLY_LINK_TRACE: join(erin, "link-trace.jsonl") };
    const erinDaemon = new Running(["--home", erin, "daemon"], erinEnv);
    // Dave's daemon makes the setup only, with no relay budget: under it, the seven joins waited on its relay minute,
    // about 20 s each. His one-shots below, which are measured, keep theirs.
    const daveDaemon = new Running(["--home", dave, "daemon"], { ...daveEnv, GHOSTLY_TEST_RELAY_REQUESTS_PER_MINUTE: "Infinity" });
    running.push(erinDaemon, daveDaemon);
    await Promise.all([erinDaemon, daveDaemon].map((d) => d.waitFor((l) => l.daemon === "ready")));
    // Dave joins Erin's private group and six more of hers through their links, then makes twelve invites nobody
    // takes, and stops.
    const groups = await Promise.all(["Crew", "One", "Two", "Three", "Four", "Five", "Six"].map(async (name) => {
      const made = ok(await ghostly(["--home", erin, "group", "create", name, "--mesh"], { env: erinEnv })).group as string;
      const link = ok(await ghostly(["--home", erin, "group", "link", made], { env: erinEnv })).link as string;
      ok(await ghostly(["--home", dave, "group", "join", link], { env: daveEnv }));
      return made;
    }));
    for (let i = 0, waiting = groups; waiting.length; i++) {
      const shown = await Promise.all(waiting.map(async (made) => ok(await ghostly(["--home", dave, "group", "show", made], { env: daveEnv }))));
      waiting = waiting.filter((_, j) => {
        const members = shown[j].members as { online: boolean }[];
        return !(shown[j].status === "active" && members.length === 2 && members.every((m) => m.online));
      });
      if (waiting.length && i > 90) throw new Error(`Dave not in ${waiting.join(", ")}: ${JSON.stringify(shown)}`);
      if (waiting.length) await new Promise((r) => setTimeout(r, 1000));
    }
    group = groups[0];
    await Promise.all(Array.from({ length: 12 }, async (_, i) => ok(await ghostly(["--home", dave, "invite", "create", "--label", `unused${i}`], { env: daveEnv }))));
    ok(await ghostly(["--home", dave, "daemon", "stop"], { env: daveEnv }));
    await daveDaemon.exited(20_000);
  }, 300_000);
  afterAll(async () => {
    await Promise.all(running.map((r) => r.stop()));
    await dht?.destroy();
    daveRelay?.close(); erinRelay?.close();
  }, 30_000);

  /** Both sides' link steps since `since`, polls aside: what kept the group's edge down. */
  function steps(since: number): string {
    const lines: string[] = [];
    for (const [dir, name] of [[dave, "dave"], [erin, "erin"]]) {
      const file = join(dir, "link-trace.jsonl");
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        try {
          // Link steps name the link's key (`me`); join steps, the group (`g`).
          const { t, me, g, step, ...rest } = JSON.parse(line) as { t: number; me?: string; g?: string; step: string };
          if (t >= since && step !== "poll") lines.push(`${((t - since) / 1000).toFixed(1).padStart(6)} ${name} ${me ?? `group ${g?.slice(0, 6)}`} ${step} ${JSON.stringify(rest)}`);
        } catch { /* a partial line */ }
      }
    }
    return lines.sort((a, b) => parseFloat(a) - parseFloat(b)).join("\n");
  }

  const counted = async (args: string[]) => {
    daveRelay.requests.length = 0;
    const since = Date.now();
    const result = await ghostly(["--home", dave, ...args], { env: daveEnv });
    // `ok` prints stderr: a one-shot that failed says each side's steps with it.
    if (result.code !== 0) result.stderr += `\nlink steps since the one-shot started:\n${steps(since)}`;
    return { result, keys: new Set(daveRelay.requests).size };
  };

  it("group send and group react start the groups only, and an edge takes each", async () => {
    const send = await counted(["group", "send", group, "hello from a one-shot", "--wait", "sent", "--timeout", "60"]);
    const sent = ok(send.result);
    expect(sent).toMatchObject({ group, sent: true });
    const react = await counted(["group", "react", group, sent.messageId as string, "👍", "--timeout", "60"]);
    expect(ok(react.result)).toMatchObject({ group, sent: true });
    // 13 chats started asked the relay about 36 keys, the six other groups' edges about 14; the group alone about 2.
    for (const [name, keys] of [["group send", send.keys], ["group react", react.keys]] as const) expect(keys, name).toBeLessThan(6);
  });

  it("group forget starts the group it forgets only", async () => {
    const { groups } = ok(await ghostly(["--home", dave, "group", "list"], { env: daveEnv })) as { groups: { id: string; name: string }[] };
    const forgotten = groups.find((g) => g.name === "Six")!.id;
    const forget = await counted(["group", "forget", forgotten, "--yes"]);
    expect(ok(forget.result)).toMatchObject({ forgotten });
    const after = ok(await ghostly(["--home", dave, "group", "list"], { env: daveEnv })) as { groups: { id: string }[] };
    expect(after.groups.map((g) => g.id)).not.toContain(forgotten);
    // 13 chats and seven groups' edges started asked the relay about 33 keys; the group alone about 2.
    expect(forget.keys).toBeLessThan(6);
  });

  it("group accept, decline, invite, remove and admin start nothing to be refused", async () => {
    // A group of Dave's own, nobody else in it: made by a one-shot, which starts no saved chat or group.
    const own = ok(await ghostly(["--home", dave, "group", "create", "Desk", "--mesh"], { env: daveEnv })).group as string;
    const refusals = [
      [["group", "accept", "nosuchgroup"], "not_found", 3],
      [["group", "decline", "nosuchgroup"], "not_found", 3],
      [["group", "accept", group], "refused", 1],
      [["group", "invite", own, "nosuchchat"], "not_found", 3],
      // A chat nobody joined: no contact to send it to, whatever starts.
      [["group", "invite", own, "unused0"], "unavailable", 1],
      [["group", "remove", own, "nosuchmember"], "not_found", 3],
      [["group", "admin", own, "nosuchmember"], "not_found", 3],
      // Erin's group, where Dave is no admin: refused for that first, as a run with its chats started says, and the
      // member it names is never looked up.
      [["group", "remove", group, "nosuchmember"], "refused", 1],
      [["group", "admin", group, "nosuchmember"], "refused", 1],
    ] as const;
    for (const [args, code, exit] of refusals) {
      const refused = await counted([...args]);
      error(refused.result, code, exit);
      // 13 chats and seven groups' edges started asked the relay about 33 keys before each was refused.
      expect(refused.keys, args.join(" ")).toBeLessThan(6);
    }
  });

  it("group leave and group link start the group they name only, and a group that is none starts nothing", async () => {
    const { groups } = ok(await ghostly(["--home", dave, "group", "list"], { env: daveEnv })) as { groups: { id: string; name: string }[] };
    const left = groups.find((g) => g.name === "Five")!.id;
    const leave = await counted(["group", "leave", left, "--yes"]);
    expect(ok(leave.result)).toMatchObject({ left });
    // A link is the admin's to share: a group of Dave's own.
    const own = ok(await ghostly(["--home", dave, "group", "create", "Links", "--mesh"], { env: daveEnv })).group as string;
    const link = await counted(["group", "link", own]);
    expect(ok(link.result)).toMatchObject({ group: own, link: expect.stringMatching(/^group1\//) });
    const off = await counted(["group", "link", own, "--off"]);
    expect(ok(off.result)).toMatchObject({ group: own, link: null });
    const unknown = await counted(["group", "leave", "nosuchgroup", "--yes"]);
    expect(unknown.result.code).toBe(3);
    // 13 chats and the groups' edges started asked the relay about 33 keys, a refusal too; the group alone about 2.
    for (const [name, keys] of [["group leave", leave.keys], ["group link", link.keys], ["group link --off", off.keys], ["group leave of no group", unknown.keys]] as const) expect(keys, name).toBeLessThan(6);
  });

  it("file wait and file save given a group's file's id alone start that group only", async () => {
    // A file Dave sent to the group, then named by its id alone, as `file wait <file>` takes it.
    const path = join(dave, "crew.txt");
    writeFileSync(path, "a file for the crew\n");
    const sent = ok(await ghostly(["--home", dave, "file", "send", group, path], { env: daveEnv })) as { file: { id: string } };
    expect(sent.file.id.startsWith(`group-${group}-out-`)).toBe(true);
    const wait = await counted(["file", "wait", sent.file.id, "--timeout", "60"]);
    const save = await counted(["file", "save", sent.file.id, "--path", join(dave, "crew-saved.txt")]);
    expect(ok(wait.result)).toMatchObject({ group, file: sent.file.id, state: "done" });
    expect(ok(save.result)).toMatchObject({ file: sent.file.id, size: 20 });
    // Read as about no chat or group, each started the 13 saved chats and the seven groups' edges: some 33 keys.
    for (const [name, keys] of [["file wait", wait.keys], ["file save", save.keys]] as const) expect(keys, name).toBeLessThan(6);
  });

  it("a member's one-shot fetches a group's file it received, named by its id alone, over that group only", async () => {
    // Dave's own sent file above is done once sent, with no edge needed: this one comes from Erin over the group's edges,
    // so it arrives only if the one-shot started that group. On dev the relay minute went to the saved chats first, and
    // `save --wait` timed out.
    ok(await ghostly(["--home", dave, "settings", "set", "autoDownloads", "false"], { env: daveEnv }));
    const bytes = randomBytes(200_000);
    const path = join(erin, "from-erin.bin");
    writeFileSync(path, bytes);
    const sent = ok(await ghostly(["--home", erin, "file", "send", group, path], { env: erinEnv })) as { messageId: string };
    type Listed = { messageId: string; file: { id: string } };
    let incoming: Listed | undefined;
    for (let i = 0; i < 15 && !incoming; i++) {
      ok(await ghostly(["--home", dave, "group", "send", group, `ping ${i}`, "--wait", "sent"], { env: daveEnv }));
      incoming = (ok(await ghostly(["--home", dave, "file", "list", group], { env: daveEnv })).files as Listed[]).find((f) => f.messageId === sent.messageId);
    }
    const id = incoming!.file.id;
    expect(id.startsWith(`group-${group}-in-`)).toBe(true);
    const accept = await counted(["file", "accept", id]);
    const save = await counted(["file", "save", id, "--path", join(dave, "from-erin-saved.bin"), "--wait", "--timeout", "90"]);
    ok(accept.result);
    ok(save.result);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    expect(sha(readFileSync(join(dave, "from-erin-saved.bin")))).toBe(sha(bytes));
    for (const [name, keys] of [["file accept", accept.keys], ["file save --wait", save.keys]] as const) expect(keys, name).toBeLessThan(6);
  });

  it("group join and group create start no saved chat or group, and the new group's link opens", async () => {
    // Joined by its link: the knock goes on the link's entry, not on a saved chat or another group's edges.
    const made = ok(await ghostly(["--home", erin, "group", "create", "Seven", "--mesh"], { env: erinEnv })).group as string;
    const link = ok(await ghostly(["--home", erin, "group", "link", made], { env: erinEnv })).link as string;
    const join = await counted(["group", "join", link]);
    expect(ok(join.result)).toMatchObject({ group: made, joined: true });
    // Made here: nothing of it is on the relays until this profile runs, and the saved chats' and groups' were not put again.
    const create = await counted(["group", "create", "Bots"]);
    const created = ok(create.result) as { group: string; link: string };
    // Started, the 13 saved chats and the seven groups' edges asked the relay about 34 to 41 keys; the join alone 6 to 9.
    expect(join.keys, "group join").toBeLessThan(15);
    expect(create.keys, "group create").toBeLessThan(6);
    // Its link opens once this profile runs: Erin joins it. Not measured, so with no relay budget (see above).
    const daemon = new Running(["--home", dave, "daemon"], { ...daveEnv, GHOSTLY_TEST_RELAY_REQUESTS_PER_MINUTE: "Infinity" });
    running.push(daemon);
    await daemon.waitFor((l) => l.daemon === "ready");
    ok(await ghostly(["--home", erin, "group", "join", created.link], { env: erinEnv }));
    for (const until = Date.now() + 120_000; ; await new Promise((r) => setTimeout(r, 1000))) {
      const shown = ok(await ghostly(["--home", erin, "group", "show", created.group], { env: erinEnv }));
      if (shown.status === "active") break;
      if (Date.now() > until) throw new Error(`Erin not in Bots: ${JSON.stringify(shown)}`);
    }
  }, 240_000);

  it("leaves the 1:1 chats unstarted only for what goes over the group's edges", () => {
    for (const method of ["group.send", "group.edit", "group.react", "group.typing"]) expect(oneGroupOnly(method), method).toBe(true);
    // The admin's name, picture, hubs and fresh secret go over the edges too (a commit or the group's metadata).
    for (const method of ["group.rename", "group.picture", "group.call", "group.hub", "group.rotate"]) expect(oneGroupOnly(method), method).toBe(true);
    // A group forgotten: its leave goes over its edges, and what a 1:1 chat carries for it is said on that chat's next session.
    expect(oneGroupOnly("group.forget")).toBe(true);
    // So does a leave (the same leave `group forget` says), and the group's link, kept in the group's own row.
    for (const method of ["group.leave", "group.link"]) expect(oneGroupOnly(method), method).toBe(true);
    // An invitation goes over the contact's 1:1 chat, and an answer to one over the chat it came by. A removal tells the
    // one removed over the chat that invited them, and a new admin takes back the invitations still out, over theirs.
    for (const method of ["group.invite", "group.accept", "group.decline", "group.join", "group.remove", "group.admin", "chat.send"]) expect(oneGroupOnly(method), method).toBe(false);
    // A group made or joined by its link needs no saved chat or group; an answer to an invitation, the chat it came by.
    // A group's file named by its id alone comes over that group's edges only; with the group named, `oneChatOnly` says so.
    for (const method of ["file.wait", "file.save", "file.action"]) {
      expect(groupFileOnly(method, { file: "group-g1-in-abc" }), method).toBe(true);
      expect(groupFileOnly(method, { file: "chat1-in-abc" }), method).toBe(false);
      expect(groupFileOnly(method, { chat: "Crew", file: "group-g1-in-abc" }), method).toBe(false);
    }
    expect(groupFileOnly("file.send", { chat: "Crew", path: "group-a.txt" })).toBe(false);
    for (const method of ["group.create", "group.join"]) expect(newGroupOnly(method), method).toBe(true);
    for (const method of ["group.accept", "group.decline", "group.forget", "invite.join"]) expect(newGroupOnly(method), method).toBe(false);
  });
});
