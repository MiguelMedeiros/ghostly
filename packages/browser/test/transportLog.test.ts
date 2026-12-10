import { describe, expect, it } from "vitest";
import { CHOICE_TTL_MS, QUIET_DROP_MS, TRANSPORT_HISTORY_MAX, TRANSPORT_LOG_MAX, TransportLog, compactTransportRows, resumeHere, type TransportEntry, type TransportSnapshot } from "../src/engine/transportLog";
// covers: transport.timeline, transport.wait

const live = (transport: TransportSnapshot["transport"], extra: Partial<TransportSnapshot> = {}): TransportSnapshot =>
  ({ live: true, transport, text: "stream", dhtOnly: false, ...extra });
const down = (extra: Partial<TransportSnapshot> = {}): TransportSnapshot => ({ live: false, text: "unavailable", dhtOnly: false, ...extra });
const kinds = (log: TransportLog) => log.entries.map(e => e.kind);
const events = (log: TransportLog) => log.history.map(e => e.kind);
const MIN = 60_000;

describe("transport log: the timeline says what matters", () => {
  it("knows when the live stretch the app quit in began, through a switch, and none when it ended off live", () => {
    // Bug hunt r7a: a contact's offer from before that moment is not answered after a restart (`resumeFloor`).
    const log = new TransportLog();
    expect(log.liveSinceAtLastRun).toBeUndefined();
    log.observe(down(), 0);
    log.observe(live("webrtc/1"), 1_000);
    log.observe(live("iroh/1"), 5_000);
    const again = new TransportLog(log.entries, log.history);
    expect(again.liveAtLastRun).toBe("iroh/1");
    expect(again.liveSinceAtLastRun).toBe(1_000);
    // Down, then live again later in that run: the stretch the next start resumes began then.
    again.observe(down(), 9 * MIN);
    again.observe(live("iroh/1"), 12 * MIN);
    const third = new TransportLog(again.entries, again.history);
    expect(third.liveSinceAtLastRun).toBe(12 * MIN);
  });

  it("a run in which the chat was never live ends what the last run was live in; one in which it was live keeps it", () => {
    // #966 follow-up: a chat that never came back since its last live stretch said "live at last run" at every start,
    // and knocked every time (all ten chats of the repro).
    const first = new TransportLog();
    first.observe(live("iroh/1"), 1 * MIN);
    const second = new TransportLog(first.entries, first.history);
    expect(second.liveAtLastRun).toBe("iroh/1");
    second.observe(down(), 30 * MIN);
    expect(second.notBackAfterRestart(31 * MIN)).toBe(true);
    const third = new TransportLog(second.entries, second.history);
    expect(third.liveAtLastRun).toBeUndefined();
    expect(third.liveSinceAtLastRun).toBeUndefined();
    // Nothing new to say, and no row: the timeline is for what people saw happen.
    expect(third.notBackAfterRestart(40 * MIN)).toBe(false);
    expect(kinds(third)).toEqual(["connected"]);
    // When it was last live is still when that stretch began, not when the run noticed it was over (#966's order).
    expect(third.lastLiveAt).toBe(1 * MIN);
    // A run that went live keeps the stretch it ends in, whatever the timer says later.
    third.observe(live("iroh/1"), 50 * MIN);
    expect(third.notBackAfterRestart(51 * MIN)).toBe(false);
    expect(new TransportLog(third.entries, third.history).liveAtLastRun).toBe("iroh/1");
  });

  it("says the first connection, and nothing while it stays on the same transport", () => {
    const log = new TransportLog();
    expect(log.observe(down(), 0)).toBe(false);
    expect(log.observe(live("webrtc/1"), 1_000)).toBe(true);
    expect(log.observe(live("webrtc/1"), 2_000)).toBe(false);
    expect(log.entries).toEqual([expect.objectContaining({ kind: "connected", transport: "webrtc/1", at: 1_000 })]);
  });

  it("adds no row when this app restarts on the same transport, one when it lands on another", () => {
    const first = new TransportLog();
    first.observe(live("iroh/1"), 0);
    let log = first;
    // The rebuild loop: the app starts again and again, every few minutes, and comes back on Iroh each time.
    for (let i = 1; i <= 10; i++) {
      log = new TransportLog(log.entries, log.history);
      log.observe(down(), i * 7 * MIN);
      log.observe(live("iroh/1"), i * 7 * MIN + 30_000);
    }
    expect(kinds(log)).toEqual(["connected"]);
    // The history has every start.
    expect(log.history.filter(e => e.kind === "live" && e.started)).toHaveLength(11);
    log = new TransportLog(log.entries, log.history);
    log.observe(live("hyperdht/1"), 100 * MIN);
    expect(log.entries.at(-1)).toMatchObject({ kind: "switched", from: "iroh/1", transport: "hyperdht/1", cause: "automatic" });
  });

  it("adds no row when the contact's app restarts: a short drop back on the same transport", () => {
    const log = new TransportLog();
    log.observe(live("hyperdht/1"), 0);
    for (let i = 1; i <= 8; i++) {
      expect(log.observe(down({ text: "dht" }), i * 7 * MIN)).toBe(true);
      log.observe(live("hyperdht/1"), i * 7 * MIN + 2 * MIN);
    }
    expect(kinds(log)).toEqual(["connected"]);
    expect(events(log).filter(k => k === "down")).toHaveLength(8);
    expect(log.history.at(-1)).toMatchObject({ kind: "live", transport: "hyperdht/1", downMs: 2 * MIN });
  });

  it("adds no row for Automatic's way back (WISP 100, revision 2026-11-08): live over Iroh's relay a moment, then on WebRTC again", () => {
    // Each start, and each short drop, came back over Iroh and moved to WebRTC a second later: two rows, a line in the chat.
    const iroh = live("iroh/1", { relayed: true });
    let log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    for (let i = 1; i <= 5; i++) {
      log = new TransportLog(log.entries, log.history);
      log.observe(down(), i * 7 * MIN);
      log.observe(iroh, i * 7 * MIN + 600);
      log.observe(live("webrtc/1"), i * 7 * MIN + 1_500);
    }
    log.observe(down({ text: "dht" }), 50 * MIN);
    log.observe(iroh, 51 * MIN);
    log.observe(live("webrtc/1"), 51 * MIN + 900);
    expect(kinds(log)).toEqual(["connected"]);
    // The history has each stretch over Iroh, and each move.
    expect(log.history.filter(e => e.kind === "switched" && e.from === "iroh/1" && e.transport === "webrtc/1")).toHaveLength(6);
    // A long outage is one row on the transport the chat is on once back, not a row for the move after it.
    log.observe(down({ text: "dht" }), 60 * MIN);
    log.observe(iroh, 60 * MIN + QUIET_DROP_MS + 1);
    log.observe(live("webrtc/1"), 60 * MIN + QUIET_DROP_MS + 900);
    expect(log.entries.slice(1)).toEqual([expect.objectContaining({ kind: "back", transport: "webrtc/1", downMs: QUIET_DROP_MS + 1 })]);
    expect(log.entries.at(-1)!.from).toBeUndefined();
    // On Iroh for a while (WebRTC did not connect), that stretch is news, and so is the move that ends it.
    log.observe(down(), 90 * MIN);
    log.observe(iroh, 90 * MIN + 1_000);
    log.observe(live("webrtc/1"), 100 * MIN);
    expect(log.entries.slice(2).map(e => [e.kind, e.from, e.transport])).toEqual([["switched", "webrtc/1", "iroh/1"], ["switched", "iroh/1", "webrtc/1"]]);
  });

  it("a long outage's row, moved off Iroh's relay onto direct WebRTC, says the new path and drops Iroh's round trip", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    log.observe(down(), MIN);
    log.observe(live("iroh/1", { relayed: true }), MIN + QUIET_DROP_MS + 1);
    log.rtt(180);
    expect(log.entries.at(-1)).toMatchObject({ kind: "back", transport: "iroh/1", relayed: true, rttMs: 180 });
    log.observe(live("webrtc/1"), MIN + QUIET_DROP_MS + 900);
    const row = log.entries.at(-1)!;
    expect(row).toMatchObject({ kind: "back", transport: "webrtc/1" });
    expect(row.relayed).toBeUndefined();
    expect(row.rttMs).toBeUndefined();
    // Measured again on where it went.
    log.rtt(30);
    expect(log.entries.at(-1)!.rttMs).toBe(30);
  });

  it("says a short drop that came back on another transport, in one row", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    log.observe(down({ text: "hold" }), 10);
    log.observe(live("iroh/1"), 20);
    expect(log.entries.slice(1)).toEqual([expect.objectContaining({ kind: "switched", from: "webrtc/1", transport: "iroh/1", cause: "dropped" })]);
  });

  it("says a long outage once, when it ends, with how long and what carried text", () => {
    const log = new TransportLog();
    log.observe(live("hyperdht/1"), 0);
    log.observe(down(), MIN);
    // The DHT path is known a moment later: the history's drop says so, and so will the row.
    expect(log.observe(down({ text: "dht" }), MIN + 5)).toBe(true);
    expect(log.observe(down({ text: "dht" }), MIN + 6)).toBe(false);
    expect(kinds(log)).toEqual(["connected"]);
    log.observe(live("hyperdht/1"), MIN + QUIET_DROP_MS + 1);
    expect(log.entries.slice(1)).toEqual([expect.objectContaining({ kind: "back", transport: "hyperdht/1", downMs: QUIET_DROP_MS + 1, fallback: "dht" })]);
    expect(log.entries[1].from).toBeUndefined();
    // On another transport: the same one row names the one that dropped.
    log.observe(down(), 20 * MIN);
    log.observe(live("iroh/1"), 30 * MIN);
    expect(log.entries[2]).toMatchObject({ kind: "back", transport: "iroh/1", from: "hyperdht/1", downMs: 10 * MIN });
  });

  it("logs every choice: a transport, the one already in use, and back to automatic", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    // Chosen and moved there: the choice's row becomes the switch.
    log.chose("you", "iroh/1", 10);
    log.observe(live("webrtc/1", { transitionTarget: "iroh/1" }), 20);
    log.observe(live("iroh/1"), 30);
    log.chose("contact", "hyperdht/1", 40);
    log.observe(live("hyperdht/1"), 50);
    // Chosen where it already is: still a row.
    log.chose("you", "hyperdht/1", 60);
    // Back to automatic, and the apps move: the same row says where it landed.
    log.chose("you", "automatic", 70);
    log.observe(live("webrtc/1"), 80);
    log.chose("contact", "automatic", 90);
    expect(log.entries.slice(1).map(e => [e.kind, e.cause, e.target ?? null, e.from ?? null, e.transport ?? null])).toEqual([
      ["switched", "you", null, "webrtc/1", "iroh/1"],
      ["switched", "contact", null, "iroh/1", "hyperdht/1"],
      ["chose", "you", "hyperdht/1", null, "hyperdht/1"],
      ["chose", "you", null, "hyperdht/1", "webrtc/1"],
      ["chose", "contact", null, null, "webrtc/1"],
    ]);
    expect(events(log).filter(k => k === "chose")).toHaveLength(5);
  });

  it("knows each side's last choice from its rows, whether it stayed a choice or became the switch", () => {
    const log = new TransportLog();
    expect([log.lastChoice("you"), log.lastChoice("contact")]).toEqual(["automatic", "automatic"]);
    log.observe(live("webrtc/1"), 0);
    log.chose("contact", "iroh/1", 10);
    expect(log.lastChoice("contact")).toBe("iroh/1");
    log.observe(live("iroh/1"), 20);
    // The choice's row became the switch: still the contact's choice.
    expect(log.entries.at(-1)).toMatchObject({ kind: "switched", cause: "contact" });
    expect(log.lastChoice("contact")).toBe("iroh/1");
    expect(log.lastChoice("you")).toBe("automatic");
    log.chose("contact", "automatic", 30);
    expect(log.lastChoice("contact")).toBe("automatic");
    // Kept with the rows, so a choice heard again after a restart is known.
    log.chose("contact", "hyperdht/1", 40);
    expect(new TransportLog(log.entries, log.history).lastChoice("contact")).toBe("hyperdht/1");
  });

  it("forgets a choice that did not land in time, or landed elsewhere", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    log.chose("you", "iroh/1", 0);
    log.observe(live("iroh/1"), CHOICE_TTL_MS + 1);
    log.chose("contact", "hyperdht/1", CHOICE_TTL_MS + 2);
    log.observe(live("webrtc/1"), CHOICE_TTL_MS + 3);
    expect(log.entries.slice(1).map(e => [e.kind, e.cause])).toEqual([["chose", "you"], ["switched", "automatic"], ["chose", "contact"], ["switched", "automatic"]]);
  });

  it("never credits a reconnect after a drop to someone's choice", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    // A choice still on its way when the link drops: coming back on it is the app reconnecting.
    log.chose("contact", "hyperdht/1", 10);
    log.observe(live("webrtc/1", { transitionTarget: "hyperdht/1" }), 11);
    log.observe(down(), 12);
    log.observe(live("hyperdht/1"), 13);
    // That choice was spent on the reconnect: a later live move to it is the app's.
    log.observe(live("webrtc/1"), 14);
    log.observe(live("hyperdht/1"), 15);
    expect(log.entries.slice(1).map(e => [e.kind, e.cause ?? null, e.transport ?? null])).toEqual([
      ["chose", "contact", "webrtc/1"], ["switched", "dropped", "hyperdht/1"],
      ["switched", "automatic", "webrtc/1"], ["switched", "automatic", "hyperdht/1"],
    ]);
  });

  it("says who chose DHT only, and when the chat leaves it and is live again", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    log.observe(down({ dhtOnly: true, text: "dht" }), 10);
    expect(log.entries[1]).toMatchObject({ kind: "dht-only", cause: "you", from: "webrtc/1" });
    // The contact chooses it too: its own row. Nothing more while both stay.
    log.observe(down({ dhtOnly: true, peerDhtOnly: true, text: "dht" }), 20);
    expect(log.observe(down({ dhtOnly: true, peerDhtOnly: true, text: "dht" }), 25)).toBe(false);
    expect(log.entries[2]).toMatchObject({ kind: "dht-only", cause: "contact" });
    // I leave it: still DHT only, because of the contact. The contact leaves: back to automatic, then live.
    expect(log.observe(down({ dhtOnly: false, peerDhtOnly: true, text: "dht" }), 30)).toBe(false);
    log.observe(down({ text: "unavailable" }), 40);
    expect(log.entries[3]).toMatchObject({ kind: "dht-left", transport: undefined });
    // Hours later, it is still not an outage: DHT only was the reason.
    log.observe(live("iroh/1"), 3 * 60 * MIN);
    expect(kinds(log)).toEqual(["connected", "dht-only", "dht-only", "dht-left", "back"]);
    expect(log.entries[4]).toMatchObject({ transport: "iroh/1" });
    expect(log.entries[4].downMs).toBeUndefined();
  });

  it("puts the contact's DHT-only choice in place of the drop it caused, and names a chosen transport on the way out", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    // The link drops a moment before the contact's envelope says why: no row for the drop.
    log.observe(down(), 1_000);
    log.observe(down({ peerDhtOnly: true, text: "dht" }), 2_000);
    expect(kinds(log)).toEqual(["connected", "dht-only"]);
    expect(log.entries[1]).toMatchObject({ cause: "contact", at: 2_000 });
    log.observe(live("webrtc/1", { preferred: "webrtc/1" }), 3_000);
    expect(log.entries.slice(2)).toEqual([expect.objectContaining({ kind: "dht-left", transport: "webrtc/1" }), expect.objectContaining({ kind: "back", transport: "webrtc/1" })]);
  });

  it("leaving DHT only for a transport is one row, not the choice again", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    log.observe(down({ dhtOnly: true, text: "dht" }), 10);
    log.observe(down({ preferred: "iroh/1" }), 20);
    log.chose("you", "iroh/1", 21);
    log.observe(live("iroh/1"), 30);
    expect(kinds(log)).toEqual(["connected", "dht-only", "dht-left", "back"]);
  });

  it("a pick out of DHT only that did not apply: the lines since it name what the chat kept, earlier ones stay", () => {
    const log = new TransportLog();
    log.observe(down({ dhtOnly: true, text: "dht" }), 0);
    log.observe(down({ preferred: "iroh/1" }), 10);
    log.observe(down({ dhtOnly: true, text: "dht" }), 20);
    log.observe(down({ preferred: "iroh/1" }), 30);
    const leftFor = () => [log.entries, log.history].map(lines => lines.filter(e => e.kind === "dht-left").map(e => e.transport ?? "automatic"));
    // Another transport than the pick, or nothing since it: no change.
    expect(log.notApplied("hyperdht/1", undefined, 25)).toBe(false);
    expect(log.notApplied("iroh/1", undefined, 31)).toBe(false);
    expect(log.notApplied("iroh/1", "webrtc/1", 25)).toBe(true);
    expect(leftFor()).toEqual([["iroh/1", "webrtc/1"], ["iroh/1", "webrtc/1"]]);
    log.observe(down({ dhtOnly: true, text: "dht" }), 40);
    log.observe(down({ preferred: "iroh/1" }), 50);
    expect(log.notApplied("iroh/1", undefined, 45)).toBe(true);
    expect(leftFor()).toEqual([["iroh/1", "webrtc/1", "automatic"], ["iroh/1", "webrtc/1", "automatic"]]);
    expect(log.entries[log.entries.length - 1]).not.toHaveProperty("transport");
    expect(log.history[log.history.length - 1]).not.toHaveProperty("transport");
  });

  it("does not repeat a DHT-only row after a restart", () => {
    const first = new TransportLog();
    first.observe(live("webrtc/1"), 0);
    first.observe(down({ dhtOnly: true, text: "dht" }), 10);
    const reopened = new TransportLog(first.entries, first.history);
    expect(reopened.observe(down({ dhtOnly: true, text: "dht" }), 100)).toBe(false);
    expect(reopened.liveNow()).toBeUndefined();
  });

  it("does not repeat a DHT-only row after a restart when a choice came after it", () => {
    // The contact is on DHT only and this side picks a transport (or the contact's record names one): the chat stays
    // on DHT only, and a restart still knows it.
    const first = new TransportLog();
    first.observe(live("webrtc/1"), 0);
    first.observe(down({ peerDhtOnly: true, text: "dht" }), 10);
    first.chose("you", "iroh/1", 20);
    const reopened = new TransportLog(first.entries, first.history);
    expect(reopened.observe(down({ peerDhtOnly: true, text: "dht" }), 100)).toBe(false);
    expect(kinds(reopened)).toEqual(["connected", "dht-only", "chose"]);
    // The same on this side's DHT only, with the contact's choice heard from its record.
    const mine = new TransportLog();
    mine.observe(live("webrtc/1"), 0);
    mine.observe(down({ dhtOnly: true, text: "dht" }), 10);
    mine.chose("contact", "hyperdht/1", 20);
    const again = new TransportLog(mine.entries, mine.history);
    expect(again.observe(down({ dhtOnly: true, text: "dht" }), 100)).toBe(false);
    expect(kinds(again)).toEqual(["connected", "dht-only", "chose"]);
  });

  it("says a switch that failed, once, and keeps the transport it stayed on", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    log.chose("you", "iroh/1", 5);
    log.observe(live("webrtc/1", { transitionTarget: "iroh/1" }), 10);
    log.observe(live("webrtc/1", { transitionError: "Transport change failed: iroh/1 did not connect in time" }), 20);
    log.observe(live("webrtc/1", { transitionError: "Transport change failed: iroh/1 did not connect in time" }), 30);
    expect(log.entries.slice(1)).toEqual([expect.objectContaining({ kind: "chose", target: "iroh/1" }), expect.objectContaining({
      kind: "failed", target: "iroh/1", transport: "webrtc/1", reason: "Transport change failed: iroh/1 did not connect in time" })]);
    // A switch to it later is not taken for that old choice.
    log.observe(live("iroh/1"), 40);
    expect(log.entries.at(-1)).toMatchObject({ kind: "switched", cause: "automatic" });
  });

  it("says a switch that failed with no live link left, and keeps failed attempts to the history", () => {
    const log = new TransportLog();
    log.observe(live("webrtc/1"), 0);
    log.observe(down({ transitionTarget: "iroh/1" }), 10);
    log.observe(down({ transitionError: "Transport preferences do not overlap." }), 20);
    expect(kinds(log)).toEqual(["connected", "failed"]);
    expect(log.entries[1]).toMatchObject({ target: "iroh/1", transport: undefined });
    expect(log.observe(down({ error: "Timed out" }), 30)).toBe(true);
    expect(log.observe(down({ error: "Timed out" }), 40)).toBe(false);
    expect(kinds(log)).toEqual(["connected", "failed"]);
    expect(log.history.at(-1)).toMatchObject({ kind: "attempt", reason: "Timed out" });
  });

  it("puts the round trip on the row of the transport in use, and keeps the latest in the history", () => {
    const log = new TransportLog();
    expect(log.rtt(40)).toBe(false);
    log.observe(live("webrtc/1"), 0);
    expect(log.rtt(42)).toBe(true);
    expect(log.rtt(45)).toBe(false);
    expect(log.rtt(80)).toBe(true);
    expect(log.history.at(-1)).toMatchObject({ kind: "live", rttMs: 80 });
    log.observe(down(), 10);
    expect(log.rtt(50)).toBe(false);
    expect(log.entries[0].rttMs).toBe(42);
  });

  it("keeps the last rows and events only", () => {
    const log = new TransportLog();
    for (let i = 0; i < TRANSPORT_HISTORY_MAX + 10; i++) {
      log.chose("you", i % 2 ? "iroh/1" : "hyperdht/1", i * 1_000);
      log.observe(live(i % 2 ? "iroh/1" : "hyperdht/1"), i * 1_000);
    }
    expect(log.entries).toHaveLength(TRANSPORT_LOG_MAX);
    expect(log.history).toHaveLength(TRANSPORT_HISTORY_MAX);
    expect(new TransportLog([...log.entries, ...log.entries], log.history).entries).toHaveLength(TRANSPORT_LOG_MAX);
  });
});

describe("transport log: rows an older release stored", () => {
  let n = 0;
  const row = (kind: TransportEntry["kind"], at: number, patch: Partial<TransportEntry> = {}): TransportEntry => ({ id: `r${++n}`, kind, at, ...patch });

  it("drops the restarts and short drops that came back on the same transport, and keeps the rest", () => {
    // Miguel's chat 1: lost/back pairs a minute or two apart, and chat 2: "Connected over WebRTC" at every start.
    const rows = [
      row("connected", 0, { transport: "webrtc/1" }),
      row("connected", 12 * MIN, { transport: "webrtc/1" }),
      row("lost", 20 * MIN, { from: "webrtc/1", fallback: "dht" }), row("back", 21 * MIN, { transport: "webrtc/1" }),
      row("switched", 25 * MIN, { cause: "you", from: "webrtc/1", transport: "hyperdht/1" }),
      row("lost", 30 * MIN, { from: "hyperdht/1" }), row("back", 32 * MIN, { transport: "hyperdht/1" }),
      row("connected", 40 * MIN, { transport: "hyperdht/1" }),
      row("lost", 50 * MIN, { from: "hyperdht/1" }), row("switched", 51 * MIN, { cause: "dropped", from: "hyperdht/1", transport: "iroh/1" }),
      row("lost", 60 * MIN, { from: "iroh/1", fallback: "dht" }), row("back", 70 * MIN, { transport: "iroh/1" }),
      row("flapping", 80 * MIN, { since: 75 * MIN, count: 3, live: true, transport: "iroh/1" }),
      row("dht-only", 90 * MIN, { cause: "contact" }),
    ];
    const compact = compactTransportRows(rows);
    expect(compact.map(e => [e.kind, e.cause ?? null, e.transport ?? null, e.downMs ?? null])).toEqual([
      ["connected", null, "webrtc/1", null],
      ["switched", "you", "hyperdht/1", null],
      ["switched", "dropped", "iroh/1", null],
      ["back", null, "iroh/1", 10 * MIN],
    ].concat([["dht-only", "contact", null, null]]));
    expect(compact[3]).toMatchObject({ fallback: "dht" });
    // Today's rows stay as they are.
    expect(compactTransportRows(compact)).toEqual(compact);
  });

  it("compacts on load, keeps the old rows in the history, and says it did", () => {
    const rows = [row("connected", 0, { transport: "webrtc/1" }), row("lost", MIN, { from: "webrtc/1" }), row("back", 2 * MIN, { transport: "webrtc/1" }), row("connected", 9 * MIN, { transport: "webrtc/1" })];
    const log = new TransportLog(rows);
    expect(log.compacted).toBe(true);
    expect(kinds(log)).toEqual(["connected"]);
    expect(events(log)).toEqual(["live", "down", "live", "live"]);
    // Saved once: loading what it saved changes nothing.
    expect(new TransportLog(log.entries, log.history).compacted).toBe(false);
  });

  it("a run of drops it stored seeds the history with no words of its own: the app says each event in its language", () => {
    const rows = [row("connected", 0, { transport: "webrtc/1" }), row("flapping", 10 * MIN, { since: 5 * MIN, count: 4, live: false, from: "webrtc/1" })];
    const log = new TransportLog(rows);
    expect(events(log)).toEqual(["live", "down"]);
    expect(log.history.every(e => e.reason === undefined)).toBe(true);
  });
});

describe("transport log: the live transport now", () => {
  it("says since when and why, past a failed switch and a silent reconnect, and nothing while not live", () => {
    const log = new TransportLog();
    expect(log.liveNow()).toBeUndefined();
    log.observe(live("webrtc/1"), 10);
    expect(log.liveNow()).toEqual({ since: 10, cause: undefined });
    log.chose("contact", "iroh/1", 15);
    log.observe(live("iroh/1"), 20);
    log.switchFailed("hyperdht/1", "unreachable", 30);
    expect(log.liveNow()).toEqual({ since: 20, cause: "contact" });
    log.observe(down(), 40);
    expect(log.liveNow()).toBeUndefined();
    // Back within the quiet window: no row, but live since it came back, still the contact's choice.
    log.observe(live("iroh/1"), 50);
    expect(log.liveNow()).toEqual({ since: 50, cause: "contact" });
  });
});

describe("transport log: a chosen transport not reached yet (WISP 100)", () => {
  const wait = (failures: number, extra: Partial<NonNullable<TransportSnapshot["waiting"]>> = {}): TransportSnapshot["waiting"] =>
    ({ transport: "hyperdht/1", by: "you", failures, ...extra });

  it("waits off live with Fallback off: no rows while it waits, attempts only in the history, and the choice's row becomes the switch", () => {
    const log = new TransportLog();
    log.observe(live("iroh/1"), 0);
    log.chose("you", "hyperdht/1", MIN);
    // Off Iroh to wait for HyperDHT: the header says so, the timeline adds nothing.
    log.observe(down({ text: "dht", waiting: wait(0) }), MIN + 10);
    expect(kinds(log)).toEqual(["connected", "chose"]);
    expect(log.history.at(-1)).toMatchObject({ kind: "down", from: "iroh/1", target: "hyperdht/1", text: "dht" });
    // Retried for 20 minutes: one history line per reason in a row, never a row.
    for (let i = 1; i <= 8; i++) log.observe(down({ text: "dht", waiting: wait(i, { error: "hyperdht/1 unreachable" }) }), MIN + i * 2 * MIN);
    log.observe(down({ text: "dht", waiting: wait(9, { error: "Your contact did not answer" }) }), 20 * MIN);
    expect(kinds(log)).toEqual(["connected", "chose"]);
    expect(log.history.filter(e => e.kind === "attempt").map(e => [e.target, e.reason])).toEqual([["hyperdht/1", "hyperdht/1 unreachable"], ["hyperdht/1", "Your contact did not answer"]]);
    // It lands, long after: the choice, not an outage or a drop.
    log.observe(live("hyperdht/1"), 25 * MIN);
    expect(log.entries.at(-1)).toMatchObject({ kind: "switched", cause: "you", from: "iroh/1", transport: "hyperdht/1" });
    expect(kinds(log)).toEqual(["connected", "switched"]);
    expect(log.history.at(-1)).toMatchObject({ kind: "switched", cause: "you", from: "iroh/1", transport: "hyperdht/1" });
    expect(log.liveNow()).toEqual({ since: 25 * MIN, cause: "you" });
  });

  it("stays live on a fallback: the failed switch is one row, later attempts are history, and landing is the choice's switch", () => {
    const log = new TransportLog();
    log.observe(live("iroh/1"), 0);
    log.chose("you", "hyperdht/1", MIN);
    log.observe(live("iroh/1", { waiting: wait(0) }), MIN + 10);
    log.switchFailed("hyperdht/1", "hyperdht/1 unreachable", MIN + 20);
    log.observe(live("iroh/1", { waiting: wait(1, { error: "hyperdht/1 unreachable" }) }), MIN + 30);
    for (let i = 2; i <= 5; i++) log.observe(live("iroh/1", { waiting: wait(i, { error: "hyperdht/1 unreachable" }) }), i * 3 * MIN);
    expect(kinds(log)).toEqual(["connected", "chose", "failed"]);
    log.observe(live("hyperdht/1"), 30 * MIN);
    // Well past the choice's two minutes, still its switch, not "a direct path was found".
    expect(log.entries.at(-1)).toMatchObject({ kind: "switched", cause: "you", from: "iroh/1", transport: "hyperdht/1" });
  });

  it("tells a wait given up for Automatic from a choice landing", () => {
    const log = new TransportLog();
    log.observe(live("iroh/1"), 0);
    log.chose("you", "hyperdht/1", MIN);
    log.observe(down({ text: "dht", waiting: wait(1) }), MIN + 10);
    log.chose("you", "automatic", 2 * MIN);
    log.observe(down({ text: "dht" }), 2 * MIN + 10);
    log.observe(live("iroh/1"), 2 * MIN + 20);
    // Back on Iroh within the quiet window: the choices are the rows, nothing reads as a drop.
    expect(kinds(log)).toEqual(["connected", "chose", "chose"]);
  });
});

describe("transport log: what a start resumes on", () => {
  /** A chat that was live on `transport` from 1 s when the profile last ran, here or on another device. */
  const lastRun = (transport: TransportSnapshot["transport"]) => {
    const log = new TransportLog();
    log.observe(down(), 0);
    log.observe(live(transport), 1_000);
    return new TransportLog(log.entries, log.history);
  };

  it("the transport it was live on, with its floor, where this app runs it", () => {
    expect(resumeHere(lastRun("iroh/1"), ["webrtc/1", "iroh/1"], ["webrtc/1", "iroh/1"])).toEqual({ resume: "iroh/1", floor: 1_000 });
  });

  it("after a handoff from a device that ran a transport this app lacks: one both run, at once, and no floor of that device's session", () => {
    // The Desktop on Linux was live with the contact on HyperDHT; the web page that took the profile back has none.
    expect(resumeHere(lastRun("hyperdht/1"), ["webrtc/1", "iroh/1"], ["webrtc/1", "iroh/1", "hyperdht/1"])).toEqual({ resume: "webrtc/1" });
    // A contact with no WebRTC: Iroh.
    expect(resumeHere(lastRun("hyperdht/1"), ["webrtc/1", "iroh/1"], ["iroh/1", "hyperdht/1"])).toEqual({ resume: "iroh/1" });
    // The other way round: the web page was live on WebRTC, the Desktop on Linux has none.
    expect(resumeHere(lastRun("webrtc/1"), ["iroh/1", "hyperdht/1"], ["webrtc/1", "iroh/1"])).toEqual({ resume: "iroh/1" });
  });

  it("nothing when nothing is shared, nothing is known of the contact, or the chat was not live", () => {
    expect(resumeHere(lastRun("hyperdht/1"), ["webrtc/1"], ["hyperdht/1"])).toEqual({});
    expect(resumeHere(lastRun("hyperdht/1"), ["webrtc/1"], undefined)).toEqual({});
    expect(resumeHere(new TransportLog(), ["webrtc/1"], ["webrtc/1"])).toEqual({});
    expect(resumeHere(undefined, ["webrtc/1"], ["webrtc/1"])).toEqual({});
  });
});
