import { describe, expect, it, vi } from "vitest";
import { MINI_APP_LIMITS } from "@ghostly/core/miniApp";
import { BROKER_REQUESTS, createBroker, PICK_AFTER_CANCEL_MS, PING_EVERY_MS, STOP_REQUESTS_PER_SECOND, UNRESPONSIVE_AFTER_MS, hasLoneSurrogate, jsonValueOf, keysBytes, runnerFor, watchApp, withoutLoneSurrogates, type AppLaunch, type AppStopReason } from "../../lib/apps/broker";
import { memoryAppId, memoryHost } from "../../lib/apps/memoryHost";

// covers: apps.web-sandbox

/**
 * The broker (WISP 1200, "The runner and the broker"): the app is known by its port, the frame may load once more
 * after `writing` and never again, and requests are bounded in size and rate. The runner and the frame are the e2e's
 * (e2e/web/apps-sandbox.spec.ts); here the protocol alone, on an in-memory host.
 */
const REF = "pubkeyalpha/chess";
const LINK = "link-1";

function setup(launch: Partial<AppLaunch> = {}, clock = { t: 1_000 }, { byReference = false, serving, pong }: { byReference?: boolean; serving?: (on: boolean) => void; pong?: (n: number) => void } = {}) {
  const host = memoryHost();
  const posted: { message: Record<string, unknown>; transfer?: Transferable[] }[] = [];
  const stops: AppStopReason[] = [];
  const broker = createBroker({
    host,
    launch: { ref: REF, digest: "d", version: "1.0.0", title: "Chess", permissions: ["chat"], entry: "<p>app</p>", chat: { linkId: LINK, name: "Ana" }, ...launch },
    view: { theme: () => "dark", locale: () => "pt-BR" },
    post: (message, transfer) => posted.push({ message: message as Record<string, unknown>, transfer }),
    stopped: (reason) => stops.push(reason),
    byReference,
    serving,
    pong,
    now: () => clock.t,
  });
  let next = 1;
  const ask = async (type: string, args: unknown[] = [], extra: Record<string, unknown> = {}) => {
    const id = next++;
    broker.message({ id, type, args, ...extra });
    await vi.waitFor(() => expect(posted.some((p) => p.message.id === id)).toBe(true));
    return posted.find((p) => p.message.id === id)!.message;
  };
  /** The runner's start: the first load, `writing`, then the load of the written app. */
  const run = () => {
    broker.load();
    broker.message({ id: 0, type: "writing", args: [] });
    broker.load();
  };
  return { host, posted, stops, broker, ask, run, clock };
}

describe("the start, and the loads of the frame", () => {
  it("one load, `writing`, then exactly one more load: the app runs", () => {
    const { broker, posted, stops } = setup();
    broker.load();
    expect(broker.phase).toBe("starting");
    broker.message({ id: 0, type: "writing", args: [] });
    expect(posted[0]!.message).toEqual({ id: 0, ok: true });
    expect(broker.phase).toBe("writing");
    broker.load();
    expect(broker.phase).toBe("running");
    expect(stops).toEqual([]);
  });

  it("a load before `writing` is a navigation: the app is torn down", () => {
    const { broker, stops } = setup();
    broker.load();
    broker.load();
    expect(stops).toEqual(["navigated"]);
    expect(broker.phase).toBe("stopped");
  });

  it("a third load (a reload, a link, a meta refresh, document.open) is a navigation", () => {
    const { broker, run, stops } = setup();
    run();
    broker.load();
    expect(stops).toEqual(["navigated"]);
  });

  it("anything but `writing` first is not the runner: torn down", () => {
    for (const first of [{ id: 0, type: "context", args: [] }, { id: 0, type: "writing", args: ["x"] }, "writing", null]) {
      const { broker, stops } = setup();
      broker.load();
      broker.message(first);
      expect(stops, JSON.stringify(first)).toEqual(["protocol"]);
    }
  });

  it("`writing` again, once the app runs, is torn down", () => {
    const { broker, run, stops } = setup();
    run();
    broker.message({ id: 5, type: "writing", args: [] });
    expect(stops).toEqual(["protocol"]);
  });

  it("nothing is read before the first load", () => {
    const { broker, posted, stops } = setup();
    broker.message({ id: 0, type: "writing", args: [] });
    expect(posted).toEqual([]);
    expect(stops).toEqual([]);
    expect(broker.phase).toBe("loading");
  });

  it("stops once, and answers nothing after", async () => {
    const { broker, run, stops, posted } = setup();
    run();
    broker.stop();
    broker.stop("closed");
    const before = posted.length;
    broker.message({ id: 9, type: "context", args: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(stops).toEqual(["stopped"]);
    expect(posted.length).toBe(before);
  });
});

describe("the watchdog: an app that holds its thread past the bound is stopped", () => {
  /** A watch on a clock the test moves, ticking as `startApp`'s interval would. */
  function watching({ boundMs = UNRESPONSIVE_AFTER_MS }: { boundMs?: number } = {}) {
    const clock = { t: 0, shown: true };
    const pings: number[] = [];
    let hung = 0;
    const watch = watchApp({ ping: (n) => pings.push(n), hung: () => { hung++; }, boundMs, now: () => clock.t, shown: () => clock.shown });
    /** One tick, `ms` after the last. */
    const tick = (ms = PING_EVERY_MS) => { clock.t += ms; watch.tick(); };
    return { clock, pings, watch, tick, hung: () => hung };
  }

  it("an app that answers each ping is never stopped, and is asked again only once it answered", () => {
    const { pings, watch, tick, hung } = watching();
    for (let i = 0; i < 60; i++) {
      tick();
      watch.pong(pings[pings.length - 1]!);
    }
    expect(pings).toHaveLength(60);
    expect(hung()).toBe(0);
  });

  it("a ping unanswered for the bound, on time-keeping ticks (the frame has a thread of its own), stops it at the bound and not before", () => {
    const { pings, tick, hung } = watching();
    tick();
    expect(pings).toEqual([1]);
    for (let i = 1; i < UNRESPONSIVE_AFTER_MS / PING_EVERY_MS; i++) tick();
    expect(hung()).toBe(0);
    // Still the one ping: an app that answers nothing is not asked again.
    expect(pings).toEqual([1]);
    tick();
    expect(hung()).toBe(1);
  });

  it("a tick that comes the bound late (the page's own thread held, as where frames share it) stops the app, though its ping was answered", () => {
    const { pings, watch, tick, hung } = watching();
    tick();
    watch.pong(pings[0]!);
    tick(UNRESPONSIVE_AFTER_MS - 1);
    expect(hung()).toBe(0);
    watch.pong(pings[pings.length - 1]!);
    tick(UNRESPONSIVE_AFTER_MS);
    expect(hung()).toBe(1);
  });

  it("an answer to an older ping is not an answer", () => {
    const { clock, pings, watch, tick, hung } = watching();
    tick();
    clock.shown = false;
    tick();
    clock.shown = true;
    tick();
    expect(pings).toEqual([1, 2]);
    watch.pong(1);
    for (let i = 0; i < UNRESPONSIVE_AFTER_MS / PING_EVERY_MS; i++) tick();
    expect(hung()).toBe(1);
  });

  it("what the page waited through while hidden (a frozen tab, a phone asleep) is not the app's: it is asked again once shown", () => {
    const { clock, pings, watch, tick, hung } = watching();
    tick();
    // Hidden with the ping out; the page frozen for a minute; its timers come back late.
    watch.hidden();
    clock.shown = false;
    tick(60_000);
    clock.shown = true;
    tick(30_000);
    expect(hung()).toBe(0);
    expect(pings).toEqual([1, 2]);
    // The `visibilitychange` came, but no tick saw the page hidden: still excused.
    watch.pong(2);
    watch.hidden();
    tick(60_000);
    expect(hung()).toBe(0);
    // Then judged as ever.
    watch.pong(3);
    tick(UNRESPONSIVE_AFTER_MS);
    expect(hung()).toBe(1);
  });

  it("the broker hands the runner's `{pong}` to the watch, answers nothing, and counts it with the requests", () => {
    const pongs: number[] = [];
    const { broker, run, posted, stops } = setup({}, { t: 1_000 }, { pong: (n) => pongs.push(n) });
    run();
    const before = posted.length;
    broker.message({ pong: 7 });
    expect(pongs).toEqual([7]);
    expect(posted.length).toBe(before);
    // Not a pong: one with an id is a request (and not JSON a request takes), one that is not a whole number is nothing.
    broker.message({ pong: 8, id: 3 });
    broker.message({ pong: 1.5 });
    expect(pongs).toEqual([7]);
    // A flood of pongs is a flood: stopped as any other far past the rate.
    for (let i = 0; i <= STOP_REQUESTS_PER_SECOND; i++) broker.message({ pong: i });
    expect(stops).toEqual(["protocol"]);
  });
});

describe("the app is its port: nothing it says names it", () => {
  it("storage goes to this app in this chat, whatever the request claims", async () => {
    const { host, run, ask } = setup();
    run();
    await host.storage.set("someone/else", LINK, "secret", "theirs");
    const forged = { ref: "someone/else", app: "someone/else", scope: "alone", linkId: "other", window: "app-0" };
    expect(await ask("storage.get", ["secret"], forged)).toEqual({ id: expect.any(Number), ok: true });
    expect(await ask("storage.set", ["k", { v: 1 }], forged)).toMatchObject({ ok: true });
    expect(await ask("storage.keys", [], forged)).toMatchObject({ ok: true, value: ["k"] });
    const mine = host.calls.filter((c) => c.op.startsWith("storage.") && c.ref !== "someone/else" || c.scope !== LINK);
    expect(host.calls.filter((c) => c.op.startsWith("storage.")).slice(1).every((c) => c.ref === REF && c.scope === LINK)).toBe(true);
    expect(mine.every((c) => c.ref === REF)).toBe(true);
    expect(host.stored.get(`someone/else ${LINK}`)?.get("secret")).toBe("theirs");
  });

  it("an app opened alone keeps its data apart from the same app in a chat", async () => {
    const { host, run, ask } = setup({ chat: null });
    run();
    await ask("storage.set", ["k", 1]);
    expect(host.stored.get(`${REF} alone`)?.get("k")).toBe(1);
    expect(host.stored.get(`${REF} ${LINK}`)).toBeUndefined();
  });

  it("storage keys and values are bounded", async () => {
    const { run, ask } = setup();
    run();
    expect(await ask("storage.get", ["k".repeat(257)])).toMatchObject({ ok: false, error: "bad-key" });
    expect(await ask("storage.get", [""])).toMatchObject({ ok: false, error: "bad-key" });
    expect(await ask("storage.get", [7])).toMatchObject({ ok: false, error: "bad-key" });
    expect(await ask("storage.set", ["k", "x".repeat(MINI_APP_LIMITS.storageValueBytes)])).toMatchObject({ ok: false, error: "too-large" });
    // A set with no value was answered too-large.
    expect(await ask("storage.set", ["k"])).toMatchObject({ ok: false, error: "bad-request" });
  });

  it("takes a value of 64 KiB under the longest key: the request has room for both", async () => {
    // The request carries the value with its key and {"id","type","args"} around them, so a 64 KiB request refused a
    // value a few dozen bytes short of the 64 KiB WISP 1200 promises. The longest key is 256 control characters,
    // six bytes each in JSON.
    const { host, run, ask } = setup();
    run();
    const key = "\u0001".repeat(MINI_APP_LIMITS.storageKeyBytes);
    const value = "x".repeat(MINI_APP_LIMITS.storageValueBytes - 2);
    expect(await ask("storage.set", [key, value])).toMatchObject({ ok: true });
    expect(host.stored.get(`${REF} ${LINK}`)?.get(key)).toBe(value);
    expect(await ask("storage.set", [key, `${value}x`])).toMatchObject({ ok: false, error: "too-large" });
  });

  it("an engine refusal reaches the app by its code: a full storage is `full`, a missing file `no-file`", async () => {
    // The engine's errors cross its RPC as "<code>: words" (engine/apps.ts). The app saw "failed" for all of them, so it
    // could not tell its 5 MiB were used up (and make room) from a passing failure.
    const { host, run, ask } = setup();
    run();
    vi.spyOn(host.storage, "set").mockRejectedValueOnce(new Error("full: This app's storage in this chat is full (5 MiB)"));
    expect(await ask("storage.set", ["k", "v"])).toMatchObject({ ok: false, error: "full" });
    vi.spyOn(host, "file").mockRejectedValueOnce(new Error("no-file: No such file in this app"));
    expect(await ask("file", ["nope.txt"])).toMatchObject({ ok: false, error: "no-file" });
    // A version a store removed, or its publisher revoked, since it started: cut off (WISP 1200 § Takedowns).
    vi.spyOn(host.storage, "set").mockRejectedValueOnce(new Error("stopped: Removed by Ghostly Store: Malware"));
    expect(await ask("storage.set", ["k", "v"])).toMatchObject({ ok: false, error: "stopped" });
    // Anything else stays "failed": the words, and codes an app has no use for, are not passed on.
    vi.spyOn(host.storage, "get").mockRejectedValueOnce(new Error("bad-scope: Not a chat of this profile"));
    expect(await ask("storage.get", ["k"])).toMatchObject({ ok: false, error: "failed" });
    vi.spyOn(host.storage, "get").mockRejectedValueOnce(new Error("IndexedDB went away"));
    expect(await ask("storage.get", ["k"])).toMatchObject({ ok: false, error: "failed" });
  });
});

describe("requests", () => {
  it("the whole API and nothing more: an unknown type is refused", async () => {
    const { run, ask } = setup();
    run();
    expect(BROKER_REQUESTS).toEqual(["context", "file", "storage.get", "storage.set", "storage.delete", "storage.keys", "chat.send", "files.pick", "files.list", "files.read", "files.forget", "files.serve", "files.unserve", "remote.read", "remote.stat", "close"]);
    for (const type of ["start", "app_broker", "eval", "storage.clear", "chat.peer", "__proto__"]) expect(await ask(type)).toMatchObject({ ok: false, error: "unknown-type" });
  });

  it("refuses what is not a request", async () => {
    const { broker, run, ask, posted } = setup();
    run();
    expect(await ask("context", [() => 1] as unknown[])).toMatchObject({ ok: false, error: "bad-request" });
    expect(await ask("context", [new Uint8Array(2)] as unknown[])).toMatchObject({ ok: false, error: "bad-request" });
    expect(await ask("context", [Number.NaN])).toMatchObject({ ok: false, error: "bad-request" });
    broker.message({ type: "context", args: [] });
    broker.message({ id: -1, type: "context", args: [] });
    broker.message({ id: 1.5, type: "context", args: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(posted.filter((p) => p.message.id === undefined || (p.message.id as number) < 0)).toEqual([]);
  });

  it("refuses a request over 66 KiB before anything sees it", async () => {
    const { host, run, ask } = setup();
    run();
    const before = host.calls.length;
    expect(await ask("storage.set", ["k", "x".repeat(MINI_APP_LIMITS.requestBytes)])).toMatchObject({ ok: false, error: "too-large" });
    expect(host.calls.length).toBe(before);
  });

  it("refuses a huge or binary request without writing it as JSON first", () => {
    // A structured clone carries what JSON.stringify takes seconds to write (a 16 MiB Uint8Array took 1.6 s on the
    // page's thread): it is refused from a count that stops at 66 KiB, and binary data from its type alone.
    const { broker, posted, run } = setup();
    run();
    // Counted by hand: a spy would keep (and print) what it was called with.
    const stringify = JSON.stringify;
    let written = 0;
    JSON.stringify = ((...args: Parameters<typeof stringify>) => { written++; return stringify(...args); }) as typeof stringify;
    const wide: Record<string, number> = {};
    for (let i = 0; i < 20_000; i++) wide[`k${i}`] = i;
    // Members JSON leaves out are walked too: one object shared 2000 times takes a step per member, not 4 million free.
    const hollow: Record<string, undefined> = {};
    for (let i = 0; i < 2_000; i++) hollow[`k${i}`] = undefined;
    const requests: [unknown[], Record<string, unknown>, string][] = [
      [[new Uint8Array(16 * 1024 * 1024)], {}, "bad-request"],
      [[new Float64Array(8)], {}, "bad-request"],
      [[new ArrayBuffer(16 * 1024 * 1024)], {}, "bad-request"],
      [[], { extra: new DataView(new ArrayBuffer(1024 * 1024)) }, "bad-request"],
      [[new Array(1_000_000)], {}, "too-large"],
      [["x".repeat(64 * 1024 * 1024)], {}, "too-large"],
      [[wide], {}, "too-large"],
      [[new Array(2_000).fill(hollow)], {}, "too-large"],
      // A String object is no JSON: its 10 million index keys are not listed one by one (1.5 s), nor 30 million (threw).
      [[new String("x".repeat(10_000_000))], {}, "bad-request"],
      [[{ a: new String("x".repeat(30_000_000)) }], {}, "bad-request"],
      [[], { extra: new String("x".repeat(30_000_000)) }, "bad-request"],
    ];
    try {
      requests.forEach(([args, extra], i) => broker.message({ id: 100 + i, type: "storage.get", args, ...extra }));
    } finally {
      JSON.stringify = stringify;
    }
    expect(written).toBe(0);
    expect(posted.slice(-requests.length).map((p) => p.message)).toEqual(requests.map(([, , error], i) => ({ id: 100 + i, ok: false, error })));
  });

  it("checks each number and member of a request within the limits once, not once per walk", async () => {
    // A storage.set of 32k zeros took 4-8 ms on the page's thread, an object of 6k members up to 12 ms: each number was
    // asked whether it was binary data, then checked twice, and each member defined one by one.
    const { broker, host, posted, run } = setup();
    run();
    const numbers = Array.from({ length: 1_000 }, (_, i) => i);
    const members = Object.fromEntries(numbers.map((i) => [`k${i}`, i]));
    // Counted by hand, as JSON.stringify above.
    const { isView } = ArrayBuffer;
    const { isFinite } = Number;
    const { defineProperty } = Object;
    const count = { isView: 0, isFinite: 0, defineProperty: 0 };
    ArrayBuffer.isView = ((value: unknown) => { count.isView++; return isView(value); }) as typeof isView;
    Number.isFinite = ((value: unknown) => { count.isFinite++; return isFinite(value); }) as typeof isFinite;
    Object.defineProperty = ((...args: Parameters<typeof defineProperty>) => { count.defineProperty++; return defineProperty(...args); }) as typeof defineProperty;
    try {
      broker.message({ id: 1, type: "storage.set", args: ["numbers", numbers] });
      broker.message({ id: 2, type: "storage.set", args: ["members", members] });
    } finally {
      ArrayBuffer.isView = isView;
      Number.isFinite = isFinite;
      Object.defineProperty = defineProperty;
    }
    expect(count.isView).toBeLessThan(10);
    expect(count.isFinite).toBe(2 * numbers.length);
    expect(count.defineProperty).toBe(0);
    await vi.waitFor(() => expect(posted.filter((p) => p.message.id === 1 || p.message.id === 2).map((p) => p.message.ok)).toEqual([true, true]));
    expect(host.stored.get(`${REF} ${LINK}`)?.get("numbers")).toEqual(numbers);
    expect(host.stored.get(`${REF} ${LINK}`)?.get("members")).toEqual(members);
  });

  it("answers at most 50 requests a second, malformed ones counted", async () => {
    const { broker, host, run, posted, clock } = setup();
    run();
    clock.t += 1_001;
    for (let i = 0; i < 10; i++) broker.message({ junk: i });
    for (let id = 1; id <= 50; id++) broker.message({ id, type: "storage.keys", args: [] });
    await vi.waitFor(() => expect(posted.filter((p) => typeof p.message.id === "number" && p.message.id >= 1).length).toBe(50));
    const answers = posted.filter((p) => (p.message.id as number) >= 1).map((p) => p.message);
    expect(answers.filter((a) => a.ok === true).length).toBe(40);
    expect(answers.filter((a) => a.error === "too-fast").length).toBe(10);
    expect(host.calls.filter((c) => c.op === "storage.keys").length).toBe(40);
    clock.t += 1_001;
    broker.message({ id: 99, type: "storage.keys", args: [] });
    await vi.waitFor(() => expect(posted.find((p) => p.message.id === 99)?.message).toMatchObject({ ok: true }));
  });

  it("stops an app that sends ten times the rate: nothing more of it is read or answered", async () => {
    const { broker, host, run, posted, stops, clock } = setup();
    run();
    clock.t += 1_001;
    for (let id = 1; id <= STOP_REQUESTS_PER_SECOND; id++) broker.message({ id, type: "storage.get", args: ["k"] });
    expect(stops).toEqual([]);
    expect(broker.phase).toBe("running");
    // The one over: read by nothing (a getter on it would throw), the app stopped, its chat closed.
    const unread = Object.defineProperty({}, "id", { enumerable: true, get() { throw new Error("read"); } });
    broker.message(unread);
    expect(stops).toEqual(["protocol"]);
    expect(broker.phase).toBe("stopped");
    const before = posted.length;
    for (let id = 1_000; id < 2_000; id++) broker.message({ id, type: "storage.get", args: ["k"] });
    await new Promise((done) => setTimeout(done, 0));
    expect(posted.length).toBe(before);
    expect(posted.filter((p) => p.message.error === "too-fast").length).toBe(STOP_REQUESTS_PER_SECOND - MINI_APP_LIMITS.requestsPerSecond);
    expect(host.calls.filter((c) => c.op === "storage.get").length).toBe(MINI_APP_LIMITS.requestsPerSecond);
    expect(host.calls.filter((c) => c.op === "chat.close").length).toBe(1);
    expect(stops).toEqual(["protocol"]);
  });

  it("keeps an app that bursts under ten times the rate, second after second", async () => {
    const { broker, run, stops, clock, ask } = setup();
    run();
    for (let second = 0; second < 5; second++) {
      clock.t += 1_001;
      for (let i = 0; i < STOP_REQUESTS_PER_SECOND; i++) broker.message({ junk: i });
    }
    expect(stops).toEqual([]);
    clock.t += 1_001;
    expect(await ask("storage.keys")).toMatchObject({ ok: true });
  });

  it("counts its seconds on a clock the device's time cannot set back: an app at half the rate is never refused or stopped", async () => {
    let wall = Date.parse("2026-12-12T10:00:00Z"), steady = 1_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => wall);
    const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => steady);
    try {
      const host = memoryHost();
      const posted: Record<string, unknown>[] = [];
      const stops: AppStopReason[] = [];
      // No `now`: the clock both clients' brokers count on.
      const broker = createBroker({
        host,
        launch: { ref: REF, digest: "d", version: "1.0.0", title: "Cinema", permissions: ["files"], entry: "<p>app</p>", chat: null },
        view: { theme: () => "dark", locale: () => "en" },
        post: (message) => posted.push(message as Record<string, unknown>),
        stopped: (reason) => stops.push(reason),
      });
      broker.load();
      broker.message({ id: 0, type: "writing", args: [] });
      broker.load();
      broker.message({ id: 1, type: "files.pick", args: [] });
      await vi.waitFor(() => expect(posted.find((p) => p.id === 1)).toMatchObject({ ok: false, error: "cancelled" }));
      // The device's time set back an hour (a correction from the network, the person's own): seconds go on all the same.
      wall -= 60 * 60_000;
      let id = 2;
      for (let second = 0; second < 12; second++) {
        steady += 1_001;
        wall += 1_001;
        for (let i = 0; i < MINI_APP_LIMITS.requestsPerSecond - 5; i++) broker.message({ id: id++, type: "storage.get", args: ["k"] });
      }
      await vi.waitFor(() => expect(posted.filter((p) => typeof p.id === "number" && p.id >= 2)).toHaveLength(id - 2));
      expect(stops).toEqual([]);
      expect(posted.filter((p) => p.error === "too-fast")).toEqual([]);
      // The wait after a cancelled pick ended with its ten seconds, not an hour later.
      host.nextPick = [{ path: "a.mp4", bytes: new Uint8Array(1) }];
      broker.message({ id, type: "files.pick", args: [] });
      await vi.waitFor(() => expect(posted.find((p) => p.id === id)).toMatchObject({ ok: true }));
    } finally {
      dateNow.mockRestore();
      performanceNow.mockRestore();
    }
  });

  it("context: the version, the chat, the client's theme and language, the name only with its permission", async () => {
    const named = setup({ permissions: ["chat", "name"] });
    named.run();
    expect((await named.ask("context")).value).toEqual({ version: "1.0.0", inChat: true, peer: null, theme: "dark", locale: "pt-BR", name: "Ana" });
    const plain = setup();
    plain.run();
    expect((await plain.ask("context")).value).toEqual({ version: "1.0.0", inChat: true, peer: null, theme: "dark", locale: "pt-BR" });
  });

  it("file: the bundle's bytes as an ArrayBuffer, handed over", async () => {
    const { host, run, ask, posted } = setup();
    run();
    host.files.set(REF, new Map([["board.svg", new Uint8Array([1, 2, 3])]]));
    const answer = await ask("file", ["board.svg"]);
    expect(new Uint8Array(answer.value as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(posted[posted.length - 1]!.transfer).toEqual([answer.value]);
    expect(await ask("file", ["../other/app"])).toMatchObject({ ok: false });
    expect(host.calls.filter((c) => c.op === "file").every((c) => c.ref === REF)).toBe(true);
  });

  it("file: the host's copy is handed over as it is, not copied again; a view on a larger buffer is copied", async () => {
    // The engine's file() is already a fresh copy: copying it again doubled what a read cost the page.
    const { host, run, ask } = setup();
    run();
    const whole = new Uint8Array([1, 2, 3]);
    vi.spyOn(host, "file").mockResolvedValueOnce(whole);
    expect((await ask("file", ["a.bin"])).value).toBe(whole.buffer);
    const shared = new Uint8Array([9, 4, 5, 6, 9]);
    vi.spyOn(host, "file").mockResolvedValueOnce(shared.subarray(1, 4));
    const part = (await ask("file", ["b.bin"])).value as ArrayBuffer;
    expect(part).not.toBe(shared.buffer);
    expect(new Uint8Array(part)).toEqual(new Uint8Array([4, 5, 6]));
  });

  it("file: the in-memory host answers a copy, so a transfer leaves its files whole", async () => {
    const host = memoryHost();
    const stored = new Uint8Array([1, 2, 3]);
    host.files.set(REF, new Map([["a.bin", stored]]));
    const read = await host.file(REF, "a.bin");
    expect(read).toEqual(stored);
    expect(read.buffer).not.toBe(stored.buffer);
  });

  it("file by reference (Desktop): where the bytes lie instead of the bytes, with the same checks and budget", async () => {
    const { host, broker, run, ask, posted, clock } = setup({}, { t: 1_000 }, { byReference: true });
    run();
    const MiB = 1024 * 1024;
    host.files.set(REF, new Map([["big.bin", new Uint8Array(6 * MiB)], ["icon.png", new Uint8Array([9])]]));
    const where = { space: "ghostly-a", id: "app-d", offset: 4096, length: 6 * MiB, sha256: "h" };
    const asked: string[] = [];
    host.fileAt = async (ref, path) => { asked.push(`${ref} ${path}`); return path === "big.bin" ? where : null; };
    const read = vi.spyOn(host, "file");
    const answer = await ask("file", ["big.bin"]);
    expect(answer).toEqual({ id: answer.id, ok: true, file: where });
    expect(posted[posted.length - 1]!.transfer).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    // Where the host cannot say (the icon, kept in memory), the bytes as before.
    expect(new Uint8Array((await ask("file", ["icon.png"])).value as ArrayBuffer)).toEqual(new Uint8Array([9]));
    expect(asked).toEqual([`${REF} big.bin`, `${REF} icon.png`]);
    expect(await ask("file", ["../other/app"])).toMatchObject({ ok: false });
    // The bytes it names count toward the 16 MiB a second as bytes carried do.
    clock.t += 1_001;
    for (let id = 50; id < 54; id++) broker.message({ id, type: "file", args: ["big.bin"] });
    await vi.waitFor(() => expect(posted.filter((p) => (p.message.id as number) >= 50).length).toBe(4));
    expect(posted.filter((p) => (p.message.id as number) >= 50).map((p) => p.message.ok === true ? "ok" : p.message.error)).toEqual(["ok", "ok", "ok", "too-fast"]);
  });

  it("file: at most a bundle's worth of bytes a second, read one file at a time", async () => {
    // 50 reads a second of a 16 MiB file made the page copy 800 MB a second and stall for most of a second.
    const { host, broker, run, posted, clock } = setup();
    run();
    const big = new Uint8Array(6 * 1024 * 1024);
    host.files.set(REF, new Map([["big.bin", big], ["small.txt", new Uint8Array([7])]]));
    let reading = 0;
    let most = 0;
    const file = host.file;
    host.file = async (ref, path) => {
      most = Math.max(most, ++reading);
      try { return await file(ref, path); } finally { reading--; }
    };
    clock.t += 1_001;
    for (let id = 1; id <= 10; id++) broker.message({ id, type: "file", args: ["big.bin"] });
    await vi.waitFor(() => expect(posted.filter((p) => (p.message.id as number) >= 1).length).toBe(10));
    const answers = (from: number) => posted.filter((p) => (p.message.id as number) >= from).map((p) => p.message);
    // 6 + 6 + 6 MiB: the third read starts under 16 MiB and is answered whole; the rest are refused unread.
    expect(answers(1).filter((a) => a.ok === true).length).toBe(3);
    expect(answers(1).filter((a) => a.error === "too-fast").length).toBe(7);
    expect(host.calls.filter((c) => c.op === "file").length).toBe(3);
    expect(most).toBe(1);
    expect(MINI_APP_LIMITS.fileBytesPerSecond).toBe(16 * 1024 * 1024);
    // A second later the budget is whole again.
    clock.t += 1_001;
    broker.message({ id: 100, type: "file", args: ["small.txt"] });
    await vi.waitFor(() => expect(posted.find((p) => p.message.id === 100)?.message).toMatchObject({ ok: true }));
  });

  it("storage.keys answers count in the same budget, by their JSON with its escapes", async () => {
    // A full scope of 256-byte keys of control characters: one byte each kept, six each as JSON, ~3.7 MB a list.
    // Uncounted, 50 lists a second made the page (and on Desktop the main thread) write ~185 MB of JSON a second.
    const { host, broker, run, posted, clock } = setup();
    run();
    const keys = Array.from({ length: 2_400 }, (_, i) => String(i).padStart(4, "0") + "\u0001".repeat(MINI_APP_LIMITS.storageKeyBytes - 4));
    for (const key of keys) await host.storage.set(REF, LINK, key, 1);
    const listJson = JSON.stringify(keys).length;
    expect(listJson).toBeGreaterThan(3_600_000);
    clock.t += 1_001;
    for (let id = 1; id <= 50; id++) broker.message({ id, type: "storage.keys", args: [] });
    await vi.waitFor(() => expect(posted.filter((p) => (p.message.id as number) >= 1).length).toBe(50));
    const answers = posted.filter((p) => (p.message.id as number) >= 1).map((p) => p.message);
    // Each list that starts under 16 MiB is answered whole: five, the rest refused unread.
    const lists = Math.ceil(MINI_APP_LIMITS.fileBytesPerSecond / listJson);
    expect(answers.filter((a) => a.ok === true).length).toBe(lists);
    expect(answers.filter((a) => a.error === "too-fast").length).toBe(50 - lists);
    expect(host.calls.filter((c) => c.op === "storage.keys").length).toBe(lists);
    const written = answers.reduce((sum, a) => sum + JSON.stringify(a).length, 0);
    expect(written).toBeLessThan(MINI_APP_LIMITS.fileBytesPerSecond + listJson + 50 * 100);
    // A second later the budget is whole again.
    clock.t += 1_001;
    broker.message({ id: 100, type: "storage.keys", args: [] });
    await vi.waitFor(() => expect(posted.find((p) => p.message.id === 100)?.message).toMatchObject({ ok: true }));
  });

  it("storage.keys answers count their UTF-8 bytes, as every answer: a CJK or emoji key is not counted low", async () => {
    // 85 x U+4E2D is 255 bytes kept, 257 as JSON with its quotes, and the comma after it.
    expect(keysBytes(["中".repeat(85)])).toBe(2 + 258);
    // ASCII as before: its length, escapes included.
    expect(keysBytes(["ab", "\u0001"])).toBe(2 + 5 + 9);
    expect(keysBytes(["😀"])).toBe(2 + 7);
    expect(keysBytes([])).toBe(2);
  });

  it("storage.keys: a full list of CJK keys spends the 16 MiB a second by its UTF-8 bytes, three times its UTF-16 length", async () => {
    const { host, broker, run, posted, clock } = setup();
    run();
    const keys = Array.from({ length: 2_400 }, (_, i) => String.fromCodePoint(0x4e00 + i) + "中".repeat(84));
    for (const key of keys) await host.storage.set(REF, LINK, key, 1);
    const listBytes = new TextEncoder().encode(JSON.stringify(keys)).byteLength;
    clock.t += 1_001;
    for (let id = 1; id <= 50; id++) broker.message({ id, type: "storage.keys", args: [] });
    await vi.waitFor(() => expect(posted.filter((p) => (p.message.id as number) >= 1).length).toBe(50));
    const answers = posted.filter((p) => (p.message.id as number) >= 1).map((p) => p.message);
    const lists = Math.ceil(MINI_APP_LIMITS.fileBytesPerSecond / listBytes);
    expect(lists).toBeLessThan(50);
    expect(answers.filter((a) => a.ok === true).length).toBe(lists);
    expect(answers.filter((a) => a.error === "too-fast").length).toBe(50 - lists);
  });

  it("close ends the app, and closes it in the chat", async () => {
    const { host, run, ask, stops } = setup();
    run();
    await ask("close");
    await vi.waitFor(() => expect(stops).toEqual(["closed"]));
    await vi.waitFor(() => expect(host.calls.some((c) => c.op === "chat.close" && c.ref === REF && c.linkId === LINK)).toBe(true));
  });
});

describe("chat", () => {
  const peerOpen = (host: ReturnType<typeof memoryHost>, app = memoryAppId(LINK, REF), linkId = LINK) => host.receive(linkId, { app, o: "open", v: "1.2.0" });

  it("opens the app in its chat when it starts, and sends what the app sends", async () => {
    const { host, run, ask } = setup();
    run();
    await vi.waitFor(() => expect(host.calls).toContainEqual({ op: "chat.open", ref: REF, linkId: LINK }));
    expect(await ask("chat.send", [{ move: "e2e4" }])).toMatchObject({ ok: true });
    expect(host.sent).toEqual([{ linkId: LINK, ref: REF, data: { move: "e2e4" } }]);
  });

  it("answers context only once the chat open has: a contact already open reads as open from the first call", async () => {
    // The contact opened the app before this side did (heard before this app ran). Before, `context` answered at once,
    // ahead of the chat open, with peer null: Chess waited for a contact who was there.
    const { host, run, ask } = setup();
    host.receive(LINK, { app: memoryAppId(LINK, REF), o: "open", v: "1.2.0" });
    run();
    expect((await ask("context")).value).toMatchObject({ peer: { version: "1.2.0" } });
  });

  it("takes a value as JSON.stringify writes it: undefined members left out, undefined in a list as null", async () => {
    // Chess saved and sent `{ ...game, d: undefined }`: refused, so no move was ever sent or kept.
    const { host, run, ask } = setup();
    run();
    await vi.waitFor(() => expect(host.calls).toContainEqual({ op: "chat.open", ref: REF, linkId: LINK }));
    host.receive(LINK, { app: memoryAppId(LINK, REF), o: "open", v: "1.2.0" });
    expect(await ask("storage.set", ["game", { m: ["e2e4"], d: undefined, x: [1, undefined] }])).toMatchObject({ ok: true });
    expect(host.stored.get(`${REF} ${LINK}`)?.get("game")).toEqual({ m: ["e2e4"], x: [1, null] });
    expect(Object.keys(host.stored.get(`${REF} ${LINK}`)!.get("game") as object)).toEqual(["m", "x"]);
    expect(await ask("chat.send", [{ k: "move", m: "e2e4", d: undefined }])).toMatchObject({ ok: true });
    expect(host.sent[host.sent.length - 1]).toEqual({ linkId: LINK, ref: REF, data: { k: "move", m: "e2e4" } });
    // Anything else that is not JSON is still refused.
    for (const bad of [new Date(), new Map(), Number.NaN]) expect(await ask("storage.set", ["k", { bad }])).toMatchObject({ ok: false, error: "bad-request" });
  });

  it("keeps a member named __proto__ as JSON.stringify does, at the top and nested", async () => {
    // A key typed by a person ("__proto__" in a shared dictionary) set the copy's prototype: storage.set was refused as
    // too-large, and chat.send and a flat storage.set lost the member without a word.
    const { host, run, ask } = setup();
    run();
    await vi.waitFor(() => expect(host.calls).toContainEqual({ op: "chat.open", ref: REF, linkId: LINK }));
    peerOpen(host);
    const nested = JSON.parse('{"words":{"__proto__":{"n":1},"cat":{"n":2}}}') as unknown;
    const flat = JSON.parse('{"__proto__":5,"b":1}') as unknown;
    expect(await ask("storage.set", ["dict", nested])).toMatchObject({ ok: true });
    expect(await ask("storage.set", ["flat", flat])).toMatchObject({ ok: true });
    expect(await ask("chat.send", [nested])).toMatchObject({ ok: true });
    const stored = host.stored.get(`${REF} ${LINK}`)!;
    expect(JSON.stringify(stored.get("dict"))).toBe(JSON.stringify(nested));
    expect(JSON.stringify(stored.get("flat"))).toBe(JSON.stringify(flat));
    expect(JSON.stringify(host.sent[host.sent.length - 1]!.data)).toBe(JSON.stringify(nested));
    // Plain JSON still, with no prototype of the app's anywhere in it.
    expect(jsonValueOf(stored.get("dict"))).toEqual(stored.get("dict"));
    expect(Object.getPrototypeOf((stored.get("dict") as { words: object }).words)).toBe(Object.prototype);
  });

  it("refuses chat without the permission, and alone", async () => {
    for (const launch of [{ permissions: [] }, { chat: null }]) {
      const { host, run, ask } = setup(launch);
      run();
      expect(await ask("chat.send", [1])).toMatchObject({ ok: false, error: "not-allowed" });
      expect(host.calls.some((c) => c.op === "chat.open")).toBe(false);
    }
  });

  it("refuses a value over 32 KiB, and passes on why the engine did not send", async () => {
    const { host, run, ask } = setup();
    run();
    expect(await ask("chat.send", ["x".repeat(MINI_APP_LIMITS.chatDataBytes)])).toMatchObject({ ok: false, error: "too-large" });
    host.sendResult = "offline";
    expect(await ask("chat.send", [1])).toMatchObject({ ok: false, error: "offline" });
  });

  it("hears the contact's app only: its chat, its id; data once the contact's app is open", async () => {
    const { host, run, posted } = setup();
    run();
    await vi.waitFor(() => expect(host.calls.some((c) => c.op === "chat.open")).toBe(true));
    await Promise.resolve();
    const app = memoryAppId(LINK, REF);
    host.receive(LINK, { app, d: "too early" });
    host.receive("link-2", { app, o: "open", v: "9.9.9" });
    host.receive(LINK, { app: memoryAppId(LINK, "someone/else"), o: "open", v: "9.9.9" });
    peerOpen(host);
    host.receive(LINK, { app, d: { move: "e7e5" } });
    host.receive(LINK, { app, o: "close" });
    const events = posted.filter((p) => "event" in p.message).map((p) => p.message);
    expect(events).toEqual([
      { event: "chat.peer", data: { open: true, version: "1.2.0" } },
      { event: "chat.message", data: { move: "e7e5" } },
      { event: "chat.peer", data: { open: false } },
    ]);
  });

  it("knows a contact's app that was open before this one started", async () => {
    const { host, run, ask } = setup();
    peerOpen(host);
    run();
    await vi.waitFor(() => expect(host.calls.some((c) => c.op === "chat.open")).toBe(true));
    await vi.waitFor(async () => expect((await ask("context")).value).toMatchObject({ peer: { version: "1.2.0" } }));
  });

  it("opened while the contact is still joining: once the contact is heard in the chat, it opens there and hears them", async () => {
    // The engine refuses the chat open until the contact's key is pinned. Before, the app was never opened in the chat
    // again: the contact's `open` was dropped, and Chess waited for them for good.
    const { host, run, ask, posted } = setup();
    const open = host.chat.open;
    let paired = false;
    host.chat.open = async (linkId, ref, version) => {
      if (!paired) { host.calls.push({ op: "chat.open refused", ref, linkId }); throw new Error("This chat is not paired yet"); }
      return open(linkId, ref, version);
    };
    run();
    expect((await ask("context")).value).toMatchObject({ inChat: true, peer: null });
    // Another chat's frame asks nothing.
    host.receive("link-2", { app: memoryAppId("link-2", REF), o: "open", v: "9.9.9" });
    await Promise.resolve();
    expect(host.calls.filter((c) => c.op.startsWith("chat.open"))).toEqual([{ op: "chat.open refused", ref: REF, linkId: LINK }]);
    // The pairing completes and the contact opens the app: this side opens it in the chat and hears them.
    paired = true;
    peerOpen(host);
    await vi.waitFor(() => expect(host.calls).toContainEqual({ op: "chat.open", ref: REF, linkId: LINK }));
    await vi.waitFor(() => expect(posted.map((p) => p.message)).toContainEqual({ event: "chat.peer", data: { open: true, version: "1.2.0" } }));
    expect((await ask("context")).value).toMatchObject({ peer: { version: "1.2.0" } });
    host.receive(LINK, { app: memoryAppId(LINK, REF), d: { move: "e7e5" } });
    expect(posted.map((p) => p.message)).toContainEqual({ event: "chat.message", data: { move: "e7e5" } });
    // Open once: later frames ask nothing more.
    peerOpen(host);
    await Promise.resolve();
    expect(host.calls.filter((c) => c.op === "chat.open")).toHaveLength(1);
  });
});

it("jsonValueOf writes a value as JSON.stringify does, or refuses it", () => {
  expect(jsonValueOf({ a: [1, "x", null, true, { b: 2 }] })).toEqual({ a: [1, "x", null, true, { b: 2 }] });
  expect(jsonValueOf({ a: 1, b: undefined, c: [undefined, { d: undefined }] })).toEqual({ a: 1, c: [null, {}] });
  const proto = JSON.parse('{"__proto__":{"x":1},"y":[{"__proto__":2}]}') as unknown;
  expect(JSON.stringify(jsonValueOf(proto))).toBe(JSON.stringify(proto));
  for (const bad of [Number.POSITIVE_INFINITY, () => 1, new Date(), new Map(), Symbol("x"), 1n, { a: new Uint8Array(1) }]) expect(typeof jsonValueOf(bad)).toBe("symbol");
  let deep: unknown = 1;
  for (let i = 0; i < 100; i++) deep = [deep];
  expect(typeof jsonValueOf(deep)).toBe("symbol");
});

describe("the runner, from what the person granted", () => {
  it("the network runner only for an app granted internet, and none where the client has no network runner", () => {
    const host = memoryHost();
    expect(runnerFor(host, { permissions: [] })).toBe("/app-frame.html");
    expect(runnerFor(host, { permissions: ["chat", "name"] })).toBe("/app-frame.html");
    expect(runnerFor(host, { permissions: ["internet"] })).toBe("/app-frame-net.html");
    expect(() => runnerFor(memoryHost("/app-frame.html", null), { permissions: ["internet"] })).toThrow(/internet/);
  });

  it("an app cannot ask its way into the network: nothing it sends changes the runner it is in", async () => {
    const { run, ask } = setup({ permissions: [] });
    run();
    for (const type of ["internet", "permissions", "runner"]) expect(await ask(type, ["internet"])).toMatchObject({ ok: false, error: "unknown-type" });
  });
});

it("asks the engine as the version it runs: every call goes to the platform of its entry's digest", async () => {
  const platform = memoryHost();
  const bound = memoryHost();
  const digests: string[] = [];
  platform.running = (digest) => { digests.push(digest); return bound; };
  const broker = createBroker({
    host: platform,
    launch: { ref: REF, digest: "digest-7", version: "1.0.0", title: "Chess", permissions: ["chat"], entry: "<p>app</p>", chat: { linkId: LINK } },
    view: { theme: () => "dark", locale: () => "en" },
    post: () => {},
    stopped: () => {},
  });
  broker.load();
  broker.message({ id: 0, type: "writing", args: [] });
  broker.load();
  broker.message({ id: 1, type: "storage.set", args: ["k", 1] });
  broker.message({ id: 2, type: "chat.send", args: [1] });
  await vi.waitFor(() => expect(bound.calls.map((c) => c.op)).toEqual(expect.arrayContaining(["chat.open", "storage.set", "chat.send"])));
  expect(digests).toEqual(["digest-7"]);
  expect(platform.calls).toEqual([]);
});

it("the read lane asks as the version it runs too: serves, reads and answers go to the platform of its digest", async () => {
  const platform = memoryHost();
  const bound = memoryHost();
  platform.running = () => bound;
  const posted: Record<string, unknown>[] = [];
  const broker = createBroker({
    host: platform,
    launch: { ref: REF, digest: "digest-7", version: "1.0.0", title: "Cinema", permissions: ["chat", "files"], entry: "<p>app</p>", chat: { linkId: LINK } },
    view: { theme: () => "dark", locale: () => "en" },
    post: (message) => posted.push(message as Record<string, unknown>),
    stopped: () => {},
  });
  const ask = async (id: number, type: string, args: unknown[] = []) => {
    broker.message({ id, type, args });
    await vi.waitFor(() => expect(posted.some((p) => p.id === id)).toBe(true));
    return posted.find((p) => p.id === id)!;
  };
  broker.load();
  broker.message({ id: 0, type: "writing", args: [] });
  broker.load();
  // Linked files are kept by the client, not a version: they stay on the outer platform.
  const film = new Uint8Array(100).fill(7);
  platform.nextPick = [{ path: "Films/Up.mp4", bytes: film }];
  const id = ((await ask(1, "files.pick")).value as { id: string }[])[0]!.id;
  await ask(2, "context");
  const serve = (await ask(3, "files.serve", [id])).value as string;
  const SERVE = "s".repeat(22);
  bound.remote.set(SERVE, film);
  expect(await ask(4, "remote.read", [SERVE, { offset: 0, length: 5 }])).toMatchObject({ ok: true });
  expect(await ask(5, "remote.stat", [SERVE])).toMatchObject({ ok: true, value: { size: film.length } });
  const app = memoryAppId(LINK, REF);
  expect(await bound.askRange(LINK, { app, request: 6, serve, file: id, offset: 0, length: 5 })).toEqual({ app, request: 6, bytes: film.subarray(0, 5), size: film.length });
  expect(bound.calls.map((c) => c.op)).toEqual(expect.arrayContaining(["ranges.serve", "ranges.read"]));
  expect(platform.calls.map((c) => c.op).filter((op) => op.startsWith("ranges."))).toEqual([]);
});

describe("linked files (WISP 1200 · Linked files)", () => {
  const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

  it("are only for an app granted `files`, in a client that keeps them", async () => {
    const { ask, run, host } = setup();
    run();
    for (const [type, args] of [["files.pick", []], ["files.list", []], ["files.read", ["a".repeat(22), { offset: 0, length: 1 }]], ["files.forget", ["all"]]] as const) {
      expect(await ask(type, [...args])).toMatchObject({ ok: false, error: "not-allowed" });
    }
    expect(host.calls.some((c) => c.op.startsWith("files."))).toBe(false);
    const granted = setup({ permissions: ["chat", "files"] });
    delete (granted.host as { linkedFiles?: unknown }).linkedFiles;
    granted.run();
    expect(await granted.ask("files.list")).toMatchObject({ ok: false, error: "not-allowed" });
  });

  it("pick asks the person through the client, keeps the links per app, and list gives them back", async () => {
    const { ask, run, host } = setup({ permissions: ["files"], title: "Cinema" });
    run();
    host.nextPick = [{ path: "Films/Up.mp4", bytes: bytes(10), modified: 5 }, { path: "Films/Up.srt", bytes: bytes(3) }];
    const picked = await ask("files.pick", [{ folder: true, accept: ["mp4", "srt"] }]);
    expect(picked).toMatchObject({ ok: true, value: [{ path: "Films/Up.mp4", size: 10, modified: 5, available: true }, { path: "Films/Up.srt", size: 3 }] });
    expect(host.calls.find((c) => c.op === "files.pick")).toEqual({ op: "files.pick", ref: REF, key: "folder mp4,srt" });
    expect(await ask("files.list")).toMatchObject({ ok: true, value: [{ path: "Films/Up.mp4" }, { path: "Films/Up.srt" }] });
    // Another app keeps none of them.
    expect(await host.linkedFiles!.list("other/app", "Other")).toEqual([]);
  });

  it("pick: the person picked nothing is `cancelled`, and options other than the call's are refused", async () => {
    const { ask, run, host } = setup({ permissions: ["files"] });
    run();
    expect(await ask("files.pick")).toMatchObject({ ok: false, error: "cancelled" });
    for (const options of [{ folder: "yes" }, { accept: "mp4" }, { accept: [".mp4"] }, { accept: ["MP4"] }, { accept: Array.from({ length: MINI_APP_LIMITS.filesAccept + 1 }, (_, i) => `e${i}`) }, [true], 1]) {
      expect(await ask("files.pick", [options]), JSON.stringify(options)).toMatchObject({ ok: false, error: "bad-request" });
    }
    expect(host.calls.filter((c) => c.op === "files.pick")).toHaveLength(1);
  });

  it("are refused with `stopped` once the engine stops the version the frame runs, as its storage is", async () => {
    const host = memoryHost();
    let revoked = false;
    const checks: { ref: string; digest: string }[] = [];
    host.running = (digest) => ({
      ...host,
      runnable: async (ref) => { checks.push({ ref, digest }); if (revoked) throw new Error("stopped: Its publisher revoked this version"); },
    });
    const posted: Record<string, unknown>[] = [];
    const broker = createBroker({
      host,
      launch: { ref: REF, digest: "d", version: "1.0.0", title: "Cinema", permissions: ["files"], entry: "<p>app</p>", chat: null },
      view: { theme: () => "dark", locale: () => "pt-BR" },
      post: (message) => posted.push(message as Record<string, unknown>),
      stopped: () => {},
    });
    broker.load();
    broker.message({ id: 0, type: "writing", args: [] });
    broker.load();
    let next = 1;
    const ask = async (type: string, args: unknown[] = []) => {
      const id = next++;
      broker.message({ id, type, args });
      await vi.waitFor(() => expect(posted.some((p) => p.id === id)).toBe(true));
      return posted.find((p) => p.id === id)!;
    };
    host.nextPick = [{ path: "Films/Up.mp4", bytes: bytes(10) }];
    const [link] = (await ask("files.pick")).value as { id: string }[];
    expect(await ask("files.list")).toMatchObject({ ok: true });
    expect(checks).toContainEqual({ ref: REF, digest: "d" });

    revoked = true;
    host.calls.length = 0;
    host.nextPick = [{ path: "Films/Up.srt", bytes: bytes(3) }];
    for (const [type, args] of [["files.pick", []], ["files.list", []], ["files.read", [link!.id, { offset: 0, length: 1 }]]] as const) {
      expect(await ask(type, [...args]), type).toMatchObject({ ok: false, error: "stopped" });
    }
    expect(host.calls.filter((c) => c.op.startsWith("files."))).toEqual([]);
  });

  it("pick: one at a time, while the person is still deciding", async () => {
    const { ask, run, host } = setup({ permissions: ["files"] });
    run();
    let decide!: () => void;
    const pick = host.linkedFiles!.pick;
    host.linkedFiles!.pick = (...a) => new Promise((resolve, reject) => { decide = () => pick(...a).then(resolve, reject); });
    host.nextPick = [{ path: "a.mp4", bytes: bytes(1) }];
    const first = ask("files.pick");
    await vi.waitFor(() => expect(decide).toBeTypeOf("function"));
    expect(await ask("files.pick")).toMatchObject({ ok: false, error: "too-fast" });
    decide();
    expect(await first).toMatchObject({ ok: true });
  });

  it("pick and list: the client's sheet is told when the app stops, so it goes with the app", async () => {
    const { run, host, broker } = setup({ permissions: ["files"] });
    run();
    const signals: (AbortSignal | undefined)[] = [];
    host.linkedFiles!.pick = (_ref, _title, _options, signal) => { signals.push(signal); return new Promise(() => {}); };
    host.linkedFiles!.list = (_ref, _title, signal) => { signals.push(signal); return new Promise(() => {}); };
    // Asked, and left waiting on the person: neither is ever answered.
    broker.message({ id: 1, type: "files.pick", args: [] });
    broker.message({ id: 2, type: "files.list", args: [] });
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals.map((s) => s?.aborted)).toEqual([false, false]);
    broker.stop("closed");
    expect(signals.map((s) => s?.aborted)).toEqual([true, true]);
  });

  it("pick: after the person cancels, the app waits before it may ask again", async () => {
    const { ask, run, host, clock } = setup({ permissions: ["files"] });
    run();
    expect(await ask("files.pick")).toMatchObject({ ok: false, error: "cancelled" });
    // Asking again at once would put the picker back in front of the person each time they close it.
    expect(await ask("files.pick")).toMatchObject({ ok: false, error: "too-fast" });
    clock.t += PICK_AFTER_CANCEL_MS - 1;
    expect(await ask("files.pick")).toMatchObject({ ok: false, error: "too-fast" });
    expect(host.calls.filter((c) => c.op === "files.pick")).toHaveLength(1);
    clock.t += 1;
    host.nextPick = [{ path: "a.mp4", bytes: bytes(1) }];
    expect(await ask("files.pick")).toMatchObject({ ok: true });
    // A pick that answered holds nothing off.
    expect(await ask("files.pick")).toMatchObject({ ok: false, error: "cancelled" });
    expect(host.calls.filter((c) => c.op === "files.pick")).toHaveLength(3);
  });

  it("read: a range of a linked file as an ArrayBuffer, handed over, by an id the client gave", async () => {
    const { ask, run, host, posted } = setup({ permissions: ["files"] });
    run();
    const data = Uint8Array.from({ length: 100 }, (_, i) => i);
    host.nextPick = [{ path: "film.mp4", bytes: data }];
    const id = ((await ask("files.pick")).value as { id: string }[])[0]!.id;
    const answer = await ask("files.read", [id, { offset: 10, length: 5 }]);
    expect(new Uint8Array(answer.value as ArrayBuffer)).toEqual(Uint8Array.from([10, 11, 12, 13, 14]));
    expect(posted.find((p) => p.message === answer)!.transfer).toEqual([answer.value]);
    // The end of the file: fewer bytes.
    expect((await ask("files.read", [id, { offset: 98, length: 50 }])).value).toHaveProperty("byteLength", 2);
    expect(host.calls.filter((c) => c.op === "files.read").every((c) => c.ref === REF)).toBe(true);
  });

  it("read: the host's copy is handed over as it is, not copied again; a view on a larger buffer is copied", async () => {
    const { ask, run, host } = setup({ permissions: ["files"] });
    run();
    host.nextPick = [{ path: "film.mp4", bytes: Uint8Array.from({ length: 100 }, (_, i) => i) }];
    const id = ((await ask("files.pick")).value as { id: string }[])[0]!.id;
    const whole = new Uint8Array([1, 2, 3]);
    vi.spyOn(host.linkedFiles!, "read").mockResolvedValueOnce(whole);
    expect((await ask("files.read", [id, { offset: 0, length: 3 }])).value).toBe(whole.buffer);
    const shared = new Uint8Array([9, 4, 5, 6, 9]);
    vi.spyOn(host.linkedFiles!, "read").mockResolvedValueOnce(shared.subarray(1, 4));
    const part = (await ask("files.read", [id, { offset: 0, length: 3 }])).value as ArrayBuffer;
    expect(part).not.toBe(shared.buffer);
    expect(new Uint8Array(part)).toEqual(new Uint8Array([4, 5, 6]));
  });

  it("read: bad ids and ranges are refused before the client reads; a changed or gone file says so", async () => {
    const { ask, run, host } = setup({ permissions: ["files"] });
    run();
    host.nextPick = [{ path: "film.mp4", bytes: bytes(100) }];
    const id = ((await ask("files.pick")).value as { id: string }[])[0]!.id;
    for (const args of [["../etc/passwd", { offset: 0, length: 1 }], [id], [id, { offset: -1, length: 1 }], [id, { offset: 0, length: 0 }], [id, { offset: 0.5, length: 1 }], [id, { offset: 2 ** 53, length: 1 }]]) {
      expect(await ask("files.read", args), JSON.stringify(args)).toMatchObject({ ok: false, error: "bad-request" });
    }
    expect(await ask("files.read", [id, { offset: 0, length: MINI_APP_LIMITS.filesReadBytes + 1 }])).toMatchObject({ ok: false, error: "too-large" });
    expect(host.calls.filter((c) => c.op === "files.read")).toHaveLength(0);
    host.linked.get(REF)!.get(id)!.bytes = bytes(101);
    expect(await ask("files.read", [id, { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "changed" });
    host.linked.get(REF)!.get(id)!.bytes = null;
    expect(await ask("files.read", [id, { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "gone" });
    expect(await ask("files.read", ["b".repeat(22), { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "gone" });
  });

  it("read shares `file`'s 16 MiB a second", async () => {
    const { ask, run, host, clock } = setup({ permissions: ["files"] });
    run();
    host.nextPick = [{ path: "big.bin", bytes: bytes(MINI_APP_LIMITS.fileBytesPerSecond) }];
    const id = ((await ask("files.pick")).value as { id: string }[])[0]!.id;
    host.files.set(REF, new Map([["board.svg", bytes(MINI_APP_LIMITS.fileBytesPerSecond - 1)]]));
    expect(await ask("file", ["board.svg"])).toMatchObject({ ok: true });
    expect(await ask("files.read", [id, { offset: 0, length: 1 }])).toMatchObject({ ok: true });
    expect(await ask("files.read", [id, { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "too-fast" });
    clock.t += 1000;
    expect(await ask("files.read", [id, { offset: 0, length: 1 }])).toMatchObject({ ok: true });
  });

  it("list shares the 16 MiB a second too: 100 000 links answer once a second, not 50 times", async () => {
    // Each answer of 100 000 library-like paths (95 characters) is about 17 MB as JSON: 50 a second made the page copy
    // 758 MB a second.
    const { ask, run, host, broker, posted, clock } = setup({ permissions: ["files"] });
    run();
    const entries = Array.from({ length: MINI_APP_LIMITS.filesEntries }, (_, i) => ({ id: "a".repeat(22), path: `Music/Artist ${i % 500}/Album ${i % 40}/${String(i).padStart(6, "0")} A song with a long enough title.flac`.padEnd(95, "x"), size: 30_000_000, modified: 1_790_000_000_000, available: true }));
    host.linkedFiles!.list = async () => entries;
    host.files.set(REF, new Map([["board.svg", bytes(1)]]));
    clock.t += 1_001;
    const lists = Array.from({ length: MINI_APP_LIMITS.requestsPerSecond - 1 }, (_, i) => 1_000 + i);
    for (const id of lists) broker.message({ id, type: "files.list", args: [] });
    await vi.waitFor(() => expect(posted.filter((p) => lists.includes(p.message.id as number))).toHaveLength(lists.length));
    const answers = posted.filter((p) => lists.includes(p.message.id as number)).map((p) => p.message);
    expect(answers.filter((a) => a.ok === true)).toHaveLength(1);
    expect(answers.filter((a) => a.error === "too-fast")).toHaveLength(lists.length - 1);
    // The list spent what `file` and `files.read` may still answer that second.
    expect(await ask("file", ["board.svg"])).toMatchObject({ ok: false, error: "too-fast" });
    clock.t += 1_000;
    expect(await ask("files.list")).toMatchObject({ ok: true });
  });

  it("list: a small one is counted too, by its bytes", async () => {
    const { ask, run, host } = setup({ permissions: ["files"] });
    run();
    host.nextPick = [{ path: "Films/Up.mp4", bytes: bytes(1) }];
    await ask("files.pick");
    host.files.set(REF, new Map([["big.bin", bytes(MINI_APP_LIMITS.fileBytesPerSecond - 50)], ["board.svg", bytes(1)]]));
    expect(await ask("file", ["big.bin"])).toMatchObject({ ok: true });
    // Under the budget when it starts: answered whole, and it passes the budget.
    expect(await ask("files.list")).toMatchObject({ ok: true, value: [{ path: "Films/Up.mp4" }] });
    expect(await ask("file", ["board.svg"])).toMatchObject({ ok: false, error: "too-fast" });
  });

  it("forget drops one link, or all of the app's", async () => {
    const { ask, run, host } = setup({ permissions: ["files"] });
    run();
    host.nextPick = [{ path: "a.mp4", bytes: bytes(1) }, { path: "b.mp4", bytes: bytes(1) }];
    const [a] = (await ask("files.pick")).value as { id: string }[];
    expect(await ask("files.forget", [a!.id])).toEqual({ id: expect.any(Number), ok: true });
    expect(((await ask("files.list")).value as unknown[])).toHaveLength(1);
    expect(await ask("files.forget", ["all"])).toMatchObject({ ok: true });
    expect(await ask("files.list")).toMatchObject({ ok: true, value: [] });
    expect(await ask("files.forget", ["../x"])).toMatchObject({ ok: false, error: "bad-request" });
  });

  // 50 forgets at once each took the Desktop's one writing lock on a thread of its own: another app's pick waited
  // seconds (agents#1033). The host is asked for the next only once the one before answered.
  it("forget: an app's forgets go to the host one at a time, in order", async () => {
    const { ask, run, host, broker, posted } = setup({ permissions: ["files"] });
    run();
    host.nextPick = Array.from({ length: 5 }, (_, i) => ({ path: `${i}.mp4`, bytes: bytes(1) }));
    const ids = ((await ask("files.pick")).value as { id: string }[]).map((e) => e.id);
    let busy = 0, most = 0;
    const order: string[] = [];
    const forget = host.linkedFiles!.forget;
    host.linkedFiles!.forget = async (ref, id) => {
      most = Math.max(most, ++busy);
      order.push(id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      busy--;
      return forget(ref, id);
    };
    ids.forEach((id, i) => broker.message({ id: 2_000 + i, type: "files.forget", args: [id] }));
    await vi.waitFor(() => expect(posted.filter((p) => (p.message.id as number) >= 2_000)).toHaveLength(ids.length));
    expect(posted.filter((p) => (p.message.id as number) >= 2_000).every((p) => p.message.ok === true)).toBe(true);
    expect(most).toBe(1);
    expect(order).toEqual(ids);
  });
});

describe("the read lane (WISP 1200 § A read lane to the contact)", () => {
  const film = Uint8Array.from({ length: 1_000 }, (_, i) => i & 0xff);
  const SERVE = "s".repeat(22);

  /** Cinema in Ana's chat, granted `chat` and `files`, with one film picked. */
  async function cinema(permissions = ["chat", "files"], serving?: (on: boolean) => void) {
    const it = setup({ permissions, title: "Cinema" }, undefined, { serving });
    it.run();
    it.host.nextPick = [{ path: "Films/Up.mp4", bytes: film }];
    const picked = permissions.includes("files") ? ((await it.ask("files.pick")).value as { id: string }[])[0]!.id : "l".repeat(22);
    // The chat open has answered: the app's id in the chat is known.
    await it.ask("context");
    return { ...it, id: picked, app: memoryAppId(LINK, REF) };
  }

  it("serve: a kept file, in a chat, for an app granted chat and files; the contact's ranges are read and answered with its size", async () => {
    const { ask, host, id, app } = await cinema();
    const served = await ask("files.serve", [id]);
    expect(served).toMatchObject({ ok: true });
    const serve = served.value as string;
    expect(host.serves.get(serve)).toEqual({ linkId: LINK, ref: REF, file: id });
    expect(await host.askRange(LINK, { app, request: 3, serve, file: id, offset: 990, length: 100 })).toEqual({ app, request: 3, bytes: film.subarray(990), size: film.length });
    // Another chat's, another app's or another serve's asks are not this app's to answer.
    let other = false;
    void host.askRange("link-2", { app, request: 4, serve, file: id, offset: 0, length: 1 }).then(() => { other = true; });
    void host.askRange(LINK, { app: "x".repeat(22), request: 5, serve, file: id, offset: 0, length: 1 }).then(() => { other = true; });
    void host.askRange(LINK, { app, request: 6, serve: SERVE, file: id, offset: 0, length: 1 }).then(() => { other = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(other).toBe(false);
    // A file that changed under the link says so.
    host.linked.get(REF)!.get(id)!.bytes = film.subarray(1);
    expect(await host.askRange(LINK, { app, request: 7, serve, file: id, offset: 0, length: 1 })).toEqual({ app, request: 7, error: "changed" });
    expect(await ask("files.unserve", [serve])).toMatchObject({ ok: true });
    expect(host.serves.size).toBe(0);
    // An ask that was on its way when it ended is still answered, so its place among the app's 4 frees.
    expect(await host.askRange(LINK, { app, request: 8, serve, file: id, offset: 0, length: 1 })).toEqual({ app, request: 8, error: "gone" });
    expect(await ask("files.unserve", [serve])).toMatchObject({ ok: true });
  });

  it("serve looks up its one link: in a library of 100 000, three serves and a read in the same second all answer", async () => {
    // Each serve listed every link, charged as the list (about 17 MB here): the second serve and the app's own reads
    // were `too-fast` for that second, and Desktop looked at every file on disk per serve.
    const { ask, host, id, clock } = await cinema();
    const link = host.linked.get(REF)!.get(id)!;
    const library = [link.entry, ...Array.from({ length: MINI_APP_LIMITS.filesEntries - 1 }, (_, i) => ({ id: "a".repeat(22), path: `Films/${String(i).padStart(6, "0")} A film with a long enough title.mp4`.padEnd(95, "x"), size: 3_000_000_000, modified: 1_790_000_000_000, available: true }))];
    host.linkedFiles!.list = async () => library;
    clock.t += 1_001;
    const serves = [await ask("files.serve", [id]), await ask("files.serve", [id]), await ask("files.serve", [id])];
    expect(serves.map((s) => s.ok)).toEqual([true, true, true]);
    expect(await ask("files.read", [id, { offset: 0, length: 1 }])).toMatchObject({ ok: true });
    expect(host.calls.filter((c) => c.op === "files.entry")).toHaveLength(3);
    // A link the host says it cannot read now is gone, as in the list.
    link.entry = { ...link.entry, available: false };
    expect(await ask("files.serve", [id])).toMatchObject({ ok: false, error: "gone" });
    // A host with no lookup: the list still finds it.
    link.entry = { ...link.entry, available: true };
    delete host.linkedFiles!.entry;
    host.linkedFiles!.list = async () => [link.entry];
    expect(await ask("files.serve", [id])).toMatchObject({ ok: true });
  });

  it("serve is refused without files or chat, alone, for an id not kept, and as the chat says", async () => {
    expect(await (await cinema(["chat"])).ask("files.serve", ["l".repeat(22)])).toMatchObject({ ok: false, error: "not-allowed" });
    expect(await (await cinema(["files"])).ask("files.serve", ["l".repeat(22)])).toMatchObject({ ok: false, error: "not-allowed" });
    const alone = setup({ permissions: ["chat", "files"], chat: null });
    alone.run();
    expect(await alone.ask("files.serve", ["l".repeat(22)])).toMatchObject({ ok: false, error: "not-allowed" });
    const { ask, host, id } = await cinema();
    expect(await ask("files.serve", ["nope"])).toMatchObject({ ok: false, error: "bad-request" });
    expect(await ask("files.serve", ["b".repeat(22)])).toMatchObject({ ok: false, error: "gone" });
    host.serveResult = "peer-closed";
    expect(await ask("files.serve", [id])).toMatchObject({ ok: false, error: "peer-closed" });
    const noLane = await cinema();
    delete (noLane.host as { ranges?: unknown }).ranges;
    expect(await noLane.ask("files.serve", [noLane.id])).toMatchObject({ ok: false, error: "not-allowed" });
    expect(await noLane.ask("remote.read", [SERVE, { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "not-allowed" });
  });

  it("remote.read gives the contact's bytes as an ArrayBuffer, handed over; remote.stat its size", async () => {
    const { ask, host, posted } = await cinema(["chat"]);
    host.remote.set(SERVE, film);
    const answer = await ask("remote.read", [SERVE, { offset: 10, length: 5 }]);
    expect(new Uint8Array(answer.value as ArrayBuffer)).toEqual(film.subarray(10, 15));
    expect(posted.find((p) => p.message === answer)!.transfer).toEqual([answer.value]);
    expect(await ask("remote.stat", [SERVE])).toMatchObject({ ok: true, value: { size: film.length } });
    expect(await ask("remote.read", ["t".repeat(22), { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "not-served" });
    expect(await ask("remote.read", [SERVE, { offset: 0, length: MINI_APP_LIMITS.remoteReadBytes + 1 }])).toMatchObject({ ok: false, error: "too-large" });
    expect(await ask("remote.read", ["short", { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "bad-request" });
    const alone = setup({ permissions: ["chat"], chat: null });
    alone.run();
    expect(await alone.ask("remote.stat", [SERVE])).toMatchObject({ ok: false, error: "not-allowed" });
  });

  it("says when the app starts and stops serving: its unserve, the contact's close, its own stop", async () => {
    const said: boolean[] = [];
    const { ask, host, id, broker, app } = await cinema(undefined, (on) => said.push(on));
    const first = (await ask("files.serve", [id])).value as string;
    await ask("files.serve", [id]);
    expect(said).toEqual([true]);
    await ask("files.unserve", [first]);
    expect(said).toEqual([true]);
    host.receive(LINK, { app, o: "open", v: "1.0.0" });
    host.receive(LINK, { app, o: "close" });
    expect(said).toEqual([true, false]);
    await ask("files.serve", [id]);
    broker.stop();
    expect(said).toEqual([true, false, true, false]);
  });

  /** Holds the engine's next serve answer until `release`: the serve has its id, the app not yet. */
  function holdServe(host: ReturnType<typeof setup>["host"]) {
    const real = host.ranges!.serve;
    let release!: () => void, answered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { answered = resolve; });
    host.ranges!.serve = async (...args) => {
      const out = await real(...args);
      answered();
      await gate;
      return out;
    };
    return { reached, release: () => { host.ranges!.serve = real; release(); } };
  }

  // The engine answers a file served again with the id it holds; an unserve of that id that overtook the serve ended
  // it in the engine, and the serve then handed the app an id the engine no longer held: the contact read not-served
  // while the panel said Sharing.
  it("an unserve sent while a serve of the same file is answered waits for it: the id stays served", async () => {
    const said: boolean[] = [];
    const { ask, host, id } = await cinema(undefined, (on) => said.push(on));
    const first = (await ask("files.serve", [id])).value as string;
    const held = holdServe(host);
    const again = ask("files.serve", [id]);
    await held.reached;
    const unserved = ask("files.unserve", [first]);
    held.release();
    expect((await again).value).toBe(first);
    expect(await unserved).toMatchObject({ ok: true });
    expect(host.serves.has(first)).toBe(true);
    expect(said).toEqual([true]);
    expect(await ask("files.unserve", [first])).toMatchObject({ ok: true });
    expect(host.serves.has(first)).toBe(false);
    expect(said).toEqual([true, false]);
  });

  it("a serve answered after the app stopped or the contact closed is not kept: the panel does not say Sharing", async () => {
    const said: boolean[] = [];
    const { ask, host, id, app, broker } = await cinema(undefined, (on) => said.push(on));
    host.receive(LINK, { app, o: "open", v: "1.0.0" });
    let held = holdServe(host);
    const closed = ask("files.serve", [id]);
    await held.reached;
    host.receive(LINK, { app, o: "close" });
    held.release();
    expect(await closed).toMatchObject({ ok: false, error: "peer-closed" });
    expect(said).toEqual([]);
    held = holdServe(host);
    // Sent as it is: a stopped app is answered nothing.
    broker.message({ id: 9_000, type: "files.serve", args: [id] });
    await held.reached;
    broker.stop("unresponsive");
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(said).toEqual([]);
  });

  // A stop that came while the serve's file was looked up, or while it waited behind another app's serve, was taken
  // as the serve's start: it went to the engine after the stop and the stopped panel said Sharing.
  it("a serve waiting behind another serve when the app stops is not sent", async () => {
    const said: boolean[] = [];
    const { ask, host, id, broker, posted } = await cinema(undefined, (on) => said.push(on));
    host.nextPick = [{ path: "Films/Brave.mp4", bytes: film }];
    const [other] = (await ask("files.pick")).value as { id: string }[];
    const asked: string[] = [];
    const serve = host.ranges!.serve;
    host.ranges!.serve = (link, ref, file) => { asked.push(file); return serve(link, ref, file); };
    const held = holdServe(host);
    broker.message({ id: 9_001, type: "files.serve", args: [id] });
    await held.reached;
    broker.message({ id: 9_002, type: "files.serve", args: [other!.id] });
    // The second one has its file and waits for the first one's turn.
    await new Promise((resolve) => setTimeout(resolve, 10));
    broker.stop("unresponsive");
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toEqual([id]);
    expect(said).toEqual([]);
    expect(posted.filter((p) => (p.message.id as number) >= 9_001)).toEqual([]);
  });

  it("a serve whose file is still looked up when the app stops is not sent", async () => {
    const said: boolean[] = [];
    const { host, id, broker } = await cinema(undefined, (on) => said.push(on));
    const entry = host.linkedFiles!.entry!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let looking = false;
    host.linkedFiles!.entry = async (ref, file) => { looking = true; await gate; return entry(ref, file); };
    const asked: string[] = [];
    const serve = host.ranges!.serve;
    host.ranges!.serve = (link, ref, file) => { asked.push(file); return serve(link, ref, file); };
    broker.message({ id: 9_003, type: "files.serve", args: [id] });
    await vi.waitFor(() => expect(looking).toBe(true));
    broker.stop("unresponsive");
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toEqual([]);
    expect(said).toEqual([]);
  });

  // Each serve kept an id in the broker (and a serve in the engine) until unserve or close, and every id it was ever
  // given stayed for as long as the app ran: an app that served on each play grew by one a call.
  it("an app that serves the same file on each play holds one serve: each serve needs its own unserve, and only the last ids ended are still answered", async () => {
    const { broker, posted, host, id, app, clock } = await cinema();
    // 40 requests a second, under the 50 an app may ask; each answered before the next.
    let next = 10_000;
    const play = async (type: string, args: unknown[]) => {
      clock.t += 25;
      const asked = next++;
      broker.message({ id: asked, type, args });
      await vi.waitFor(() => expect(posted[posted.length - 1]?.message.id).toBe(asked), { interval: 1 });
      return posted[posted.length - 1]!.message;
    };
    const ids = new Set<string>();
    for (let i = 0; i < 200; i++) ids.add((await play("files.serve", [id])).value as string);
    expect(ids.size).toBe(1);
    expect(host.serves.size).toBe(1);
    const [serve] = ids as Set<string>;
    expect(await host.askRange(LINK, { app, request: 1, serve: serve!, file: id, offset: 0, length: 10 })).toEqual({ app, request: 1, bytes: film.subarray(0, 10), size: film.length });
    // It stays served until the last of its serves is unserved.
    for (let i = 0; i < 199; i++) await play("files.unserve", [serve]);
    expect(host.serves.size).toBe(1);
    expect(await host.askRange(LINK, { app, request: 2, serve: serve!, file: id, offset: 0, length: 1 })).toMatchObject({ bytes: film.subarray(0, 1) });
    await play("files.unserve", [serve]);
    expect(host.serves.size).toBe(0);
    // Served and unserved 40 times: an ask under one of the last ids ended is answered, one under the first is not this app's.
    const cycled: string[] = [];
    for (let i = 0; i < 40; i++) {
      const again = (await play("files.serve", [id])).value as string;
      await play("files.unserve", [again]);
      cycled.push(again);
    }
    expect(await host.askRange(LINK, { app, request: 3, serve: cycled[cycled.length - 1]!, file: id, offset: 0, length: 1 })).toEqual({ app, request: 3, error: "gone" });
    let answered = false;
    void host.askRange(LINK, { app, request: 4, serve: cycled[0]!, file: id, offset: 0, length: 1 }).then(() => { answered = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false);
  });

  it("remote.read shares `file`'s 16 MiB a second", async () => {
    const { ask, host, clock } = await cinema(["chat"]);
    host.remote.set(SERVE, new Uint8Array(MINI_APP_LIMITS.remoteReadBytes));
    const reads = MINI_APP_LIMITS.fileBytesPerSecond / MINI_APP_LIMITS.remoteReadBytes;
    for (let i = 0; i < reads; i++) expect(await ask("remote.read", [SERVE, { offset: 0, length: MINI_APP_LIMITS.remoteReadBytes }])).toMatchObject({ ok: true });
    expect(await ask("remote.read", [SERVE, { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "too-fast" });
    clock.t += 1000;
    expect(await ask("remote.read", [SERVE, { offset: 0, length: 1 }])).toMatchObject({ ok: true });
  });

  // The contact's reads went one at a time: 4 asked at once took 4 round trips, and a stat waited for every 1 MiB
  // read before it, where the read lane keeps 4 in flight (3.6x slower than the engine on a 120 ms contact).
  it("remote.read and remote.stat asked at once all reach the contact before any answers", async () => {
    const { host, broker, posted } = await cinema(["chat"]);
    const asked: { offset: number; length: number; answer: (bytes: Uint8Array) => void }[] = [];
    host.ranges!.read = (_link, _ref, _serve, offset, length) => new Promise((resolve) => {
      asked.push({ offset, length, answer: (bytes) => resolve({ bytes, size: 64 * MINI_APP_LIMITS.remoteReadBytes }) });
    });
    const MiB = MINI_APP_LIMITS.remoteReadBytes;
    for (let i = 0; i < 3; i++) broker.message({ id: 4_000 + i, type: "remote.read", args: [SERVE, { offset: i * MiB, length: MiB }] });
    broker.message({ id: 4_003, type: "remote.stat", args: [SERVE] });
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    expect(asked.map((a) => [a.offset, a.length])).toEqual([[0, MiB], [MiB, MiB], [2 * MiB, MiB], [0, 1]]);
    asked[3]!.answer(new Uint8Array(1));
    await vi.waitFor(() => expect(posted.map((p) => (p.message as { id: number }).id)).toContain(4_003));
    for (const a of asked.slice(0, 3)) a.answer(new Uint8Array(MiB));
    await vi.waitFor(() => expect(posted.filter((p) => [4_000, 4_001, 4_002].includes((p.message as { id: number }).id))).toHaveLength(3));
  });

  it("remote.read asked at once still keeps to the 16 MiB a second: the asks not answered yet count", async () => {
    const { ask, host, broker } = await cinema(["chat"]);
    const pending: (() => void)[] = [];
    const MiB = MINI_APP_LIMITS.remoteReadBytes;
    host.ranges!.read = () => new Promise((resolve) => { pending.push(() => resolve({ bytes: new Uint8Array(MiB), size: MiB })); });
    const reads = MINI_APP_LIMITS.fileBytesPerSecond / MiB;
    for (let i = 0; i < reads; i++) broker.message({ id: 5_000 + i, type: "remote.read", args: [SERVE, { offset: 0, length: MiB }] });
    await vi.waitFor(() => expect(pending).toHaveLength(reads));
    expect(await ask("remote.read", [SERVE, { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "too-fast" });
    for (const answer of pending) answer();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await ask("remote.read", [SERVE, { offset: 0, length: 1 }])).toMatchObject({ ok: false, error: "too-fast" });
  });

  // agents#1766: the contact's limits answered `busy`, which reached the app as a generic `failed`: no sign to back off.
  it("a remote.read the contact refuses as busy is too-fast for the app: a wait, not a failure", async () => {
    const { ask, host } = await cinema(["chat"]);
    host.remote.set(SERVE, film);
    vi.spyOn(host.ranges!, "read").mockResolvedValueOnce({ error: "busy" });
    expect(await ask("remote.read", [SERVE, { offset: 0, length: 5 }])).toMatchObject({ ok: false, error: "too-fast" });
    expect(await ask("remote.read", [SERVE, { offset: 0, length: 5 }])).toMatchObject({ ok: true });
  });

  // A contact that never answered an `ar-get` held the app's one read chain: its own files.read, files.list and
  // files.serve waited for good behind it. The contact's reads wait for the contact only.
  it("a remote.read the contact never answers holds no read of the app's own", async () => {
    const { ask, host, broker, id } = await cinema();
    let reads = 0;
    host.ranges!.read = () => { reads++; return new Promise(() => {}); };
    broker.message({ id: 3_000, type: "remote.read", args: [SERVE, { offset: 0, length: 1 }] });
    broker.message({ id: 3_001, type: "remote.stat", args: [SERVE] });
    expect(await ask("files.read", [id, { offset: 0, length: 4 }])).toMatchObject({ ok: true });
    expect(await ask("files.list")).toMatchObject({ ok: true });
    expect(await ask("files.serve", [id])).toMatchObject({ ok: true });
    expect(reads).toBe(2);
  });
});

// WISP 1200 § The broker's messages: Desktop's IPC is read with serde_json, which refuses half a surrogate pair, so one
// rule on both runners. The web took a request holding one, Desktop answered it `failed`; an answer holding one never
// reached a Desktop app, which waited a minute. Desktop's runner and opener: desktopRunner.test.ts, desktopOpener.test.ts.
describe("a lone surrogate (half an emoji)", () => {
  const half = "\u{1F600}".slice(0, 1);
  const low = "\u{1F600}".slice(1);

  it("refuses a request holding one in a value or a member name as bad-request, and passes a whole emoji", async () => {
    const { host, run, ask } = setup();
    run();
    await vi.waitFor(() => expect(host.calls).toContainEqual({ op: "chat.open", ref: REF, linkId: LINK }));
    host.receive(LINK, { app: memoryAppId(LINK, REF), o: "open", v: "1.2.0" });
    for (const args of [[`k${half}`, "v"], ["k", `v${half}`], ["k", { [`m${half}`]: 1 }], ["k", { a: [{ b: low }] }]]) {
      expect(await ask("storage.set", args), JSON.stringify(args)).toMatchObject({ ok: false, error: "bad-request" });
    }
    expect(await ask("storage.get", [`k${half}`])).toMatchObject({ ok: false, error: "bad-request" });
    expect(await ask("chat.send", [{ text: `hi ${half}` }])).toMatchObject({ ok: false, error: "bad-request" });
    expect(host.calls.filter((c) => c.op === "storage.set" || c.op === "storage.get")).toEqual([]);
    expect(host.sent).toEqual([]);
    // A member left out (undefined) is not sent, so its name is not read.
    expect(await ask("storage.set", ["k", { [`m${half}`]: undefined, n: 1 }])).toMatchObject({ ok: true });
    expect(await ask("storage.set", ["\u{1F600}", { "\u{1F600}": "\u{1F600}" }])).toMatchObject({ ok: true });
    expect(await ask("chat.send", ["\u{1F600}"])).toMatchObject({ ok: true });
    expect(host.sent).toEqual([{ linkId: LINK, ref: REF, data: "\u{1F600}" }]);
  });

  it("answers a stored value holding one at once, with U+FFFD in its place", async () => {
    // Stored before this rule (a restored backup, a web client that took it): it cannot be refused now.
    const { host, run, ask } = setup();
    host.stored.set(`${REF} ${LINK}`, new Map<string, unknown>([["game", { [`m${half}`]: [`v${low}`, "\u{1F600}"] }], [`k${half}`, 1]]) as never);
    run();
    expect((await ask("storage.get", ["game"])).value).toEqual({ "m\uFFFD": ["v\uFFFD", "\u{1F600}"] });
    expect((await ask("storage.keys")).value).toEqual(["game", "k\uFFFD"]);
  });

  it("hands the app a contact's message holding one with U+FFFD in its place", async () => {
    const { host, run, posted } = setup();
    run();
    await vi.waitFor(() => expect(host.calls).toContainEqual({ op: "chat.open", ref: REF, linkId: LINK }));
    await Promise.resolve();
    host.receive(LINK, { app: memoryAppId(LINK, REF), o: "open", v: "1.2.0" });
    host.receive(LINK, { app: memoryAppId(LINK, REF), d: { move: `e4${half}`, [`${low}`]: true } });
    await vi.waitFor(() => expect(posted.map((p) => p.message).filter((m) => m.event === "chat.message")).toEqual([
      { event: "chat.message", data: { move: "e4\uFFFD", "\uFFFD": true } },
    ]));
  });

  it("is found in strings and member names, nested, and replaced only there", () => {
    expect(hasLoneSurrogate(half)).toBe(true);
    expect(hasLoneSurrogate({ a: [{ [low]: 1 }] })).toBe(true);
    expect(hasLoneSurrogate([1, null, true, { a: `x${low}${half}` }])).toBe(true);
    for (const fine of ["\u{1F600}", `${half}${low}`, { "\u{1F600}": ["\u{1F600}"] }, 1, null, new Uint8Array([0xd8, 0x3d])]) expect(hasLoneSurrogate(fine)).toBe(false);
    expect(typeof jsonValueOf({ a: half })).toBe("symbol");
    expect(typeof jsonValueOf({ [half]: 1 })).toBe("symbol");
    expect(typeof jsonValueOf([low])).toBe("symbol");
    expect(typeof jsonValueOf({ [low]: 1 })).toBe("symbol");
    expect(jsonValueOf({ a: "\u{1F600}" })).toEqual({ a: "\u{1F600}" });
    // Nothing to replace: the very same value, its bytes and transfer list untouched.
    const bytes = new ArrayBuffer(4);
    const answer = { id: 1, ok: true, value: bytes };
    expect(withoutLoneSurrogates(answer)).toBe(answer);
    const fixed = withoutLoneSurrogates({ id: 2, ok: true, value: { [`${half}x`]: [half, bytes, "\u{1F600}"] } });
    expect(fixed).toEqual({ id: 2, ok: true, value: { "\uFFFDx": ["\uFFFD", bytes, "\u{1F600}"] } });
    expect(fixed.value["\uFFFDx"]![1]).toBe(bytes);
    const proto = withoutLoneSurrogates(JSON.parse(`{"__proto__":{"a":"\\ud83d"}}`) as Record<string, unknown>);
    expect(Object.keys(proto)).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(proto, "__proto__")!.value).toEqual({ a: "\uFFFD" });
  });
});
