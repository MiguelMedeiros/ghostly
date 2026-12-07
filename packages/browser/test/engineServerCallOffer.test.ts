import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineEvent, RpcResponse } from "../src/shared/rpc";
// covers: extension.engine, calls.ring-elsewhere

/**
 * A page that attaches while a contact's call rings hears the offer too. The extension's peer runs with no tab open:
 * a call that came in before the person opened Ghostly used to show nothing, while the caller kept ringing.
 */
type Events = { onCallSignal(linkId: string, signal: string): void };
const fake = vi.hoisted(() => ({ nodes: [] as { events: Events; record: (string | null)[] }[] }));

vi.mock("../src/engine/node", () => ({
  GhostlyNode: class {
    /** What the pages put in this profile's call record (`setCallSignal`), in order. */
    record: (string | null)[] = [];
    constructor(public events: Events) { fake.nodes.push(this); }
    start() { return Promise.resolve(); }
    getState() { return { links: [] }; }
    async getMessages() { return []; }
    setActiveLink() {}
    async setCallSignal({ signal }: { signal: string | null }) { this.record.push(signal); }
  },
}));

const { EngineServer } = await import("../src/engine/server");
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const offer = (ts = Date.now()) => JSON.stringify({ t: "o", ts, u: "abcd", p: "abcdefghijklmnopqrstuv", f: "a".repeat(64), s: "actpass" });
const hangUp = () => JSON.stringify({ t: "h", ts: Date.now() });

function client() {
  const posted: (EngineEvent | RpcResponse)[] = [];
  return { posted, post: (message: EngineEvent | RpcResponse) => void posted.push(message), signals: () => posted.filter((m) => m.kind === "call-signal") };
}

async function started() {
  const server = new EngineServer();
  await server.ready;
  return { server, node: fake.nodes.at(-1)! };
}

describe("a call that rings before the page opens", () => {
  it("reaches a page that attaches during the ring, after the state", async () => {
    const { server, node } = await started();
    const ringing = offer();
    node.events.onCallSignal("link-1", ringing);

    const page = client();
    server.attach(page);
    await flush();
    expect(page.signals()).toEqual([{ kind: "call-signal", linkId: "link-1", signal: ringing }]);
    expect(page.posted[0]).toMatchObject({ kind: "state" });
  });

  it("not once the contact hung up, this app answered or declined, or the offer is too old to answer", async () => {
    const { server, node } = await started();
    node.events.onCallSignal("hung-up", offer());
    node.events.onCallSignal("hung-up", hangUp());
    node.events.onCallSignal("answered", offer());
    await server.handle(client(), { kind: "request", id: 1, method: "setCallSignal", params: { linkId: "answered", signal: "{}" } } as never);
    node.events.onCallSignal("stale", offer(Date.now() - 10 * 60_000));

    const page = client();
    server.attach(page);
    await flush();
    expect(page.signals()).toEqual([]);
  });
});

/**
 * The extension's tabs share one engine, and a call rings in each. One answered it or declined it, and the others rang on
 * to their timeout, then wrote "Missed call" into the history of a call that was on; a Decline in one ended it.
 */
describe("a call one page answers or declines", () => {
  const answer = (o: number) => JSON.stringify({ t: "a", ts: Date.now(), o });
  const setCallSignal = (linkId: string, signal: string | null) => ({ kind: "request", id: 1, method: "setCallSignal", params: { linkId, signal } }) as never;
  const handled = (page: ReturnType<typeof client>) => page.posted.filter((m) => m.kind === "call-handled");

  it("stops ringing on the other pages, not on the one that took it", async () => {
    const { server, node } = await started();
    const [first, second, third] = [client(), client(), client()];
    for (const page of [first, second, third]) server.attach(page);
    await flush();
    const ts = Date.now();
    node.events.onCallSignal("answered", offer(ts));
    node.events.onCallSignal("declined", offer(ts));

    await server.handle(first, setCallSignal("answered", answer(ts)));
    await server.handle(second, setCallSignal("declined", hangUp()));
    expect(handled(first)).toEqual([{ kind: "call-handled", linkId: "declined" }]);
    expect(handled(second)).toEqual([{ kind: "call-handled", linkId: "answered" }]);
    expect(handled(third)).toEqual([{ kind: "call-handled", linkId: "answered" }, { kind: "call-handled", linkId: "declined" }]);
  });

  it("says nothing for a signal sent while nothing rang, nor for a clear", async () => {
    const { server, node } = await started();
    const [first, second] = [client(), client()];
    for (const page of [first, second]) server.attach(page);
    await flush();
    // The call is on: the next answer or hang-up is no page taking a ring.
    node.events.onCallSignal("on", offer());
    await server.handle(first, setCallSignal("on", answer(Date.now())));
    await server.handle(first, setCallSignal("on", hangUp()));
    await server.handle(first, setCallSignal("quiet", hangUp()));
    node.events.onCallSignal("cleared", offer());
    await server.handle(first, setCallSignal("cleared", null));
    expect(handled(second)).toEqual([{ kind: "call-handled", linkId: "on" }]);
  });
});

/**
 * A page clears its call record a few seconds after its own hang-up (useWebRTC). The contact may have rung right back
 * by then: that clear forgot their new call here, and a page that answered it later told the others nothing, so they
 * rang on, wrote "Missed call" over a call that was on, and cleared its record when they rang out.
 */
describe("a call-back ringing when a page clears its own hang-up", () => {
  const answer = (o: number) => JSON.stringify({ t: "a", ts: Date.now(), o });
  const setCallSignal = (linkId: string, signal: string | null) => ({ kind: "request", id: 1, method: "setCallSignal", params: { linkId, signal } }) as never;
  const handled = (page: ReturnType<typeof client>) => page.posted.filter((m) => m.kind === "call-handled");
  let now = 0;
  const at = (ms: number) => void (now = ms);
  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  /** Pages `declined` and `other` attached; `declined` declined the contact's call at 0 s, and they rang right back at 1 s. */
  async function calledBack() {
    const { server, node } = await started();
    const [declined, other] = [client(), client()];
    for (const page of [declined, other]) server.attach(page);
    await flush();
    const base = now;
    node.events.onCallSignal("x", offer());
    await server.handle(declined, setCallSignal("x", hangUp()));
    at(base + 1000);
    const ts = Date.now();
    node.events.onCallSignal("x", offer(ts));
    return { server, node, declined, other, ts, base };
  }
  /** Whether a page opened now would ring the contact's call. */
  async function stillRings(server: InstanceType<typeof EngineServer>) {
    const late = client();
    server.attach(late);
    await flush();
    return late.signals().length > 0;
  }

  it("answered on another page after the clear went out: this page is told, and nothing clears the answer", async () => {
    const { server, node, declined, other, ts, base } = await calledBack();
    expect(handled(other)).toEqual([{ kind: "call-handled", linkId: "x" }]);
    at(base + 5000);
    await server.handle(declined, setCallSignal("x", null));
    expect(handled(other)).toHaveLength(1);
    expect(await stillRings(server)).toBe(true);

    at(base + 8000);
    await server.handle(other, setCallSignal("x", answer(ts)));
    expect(handled(declined)).toEqual([{ kind: "call-handled", linkId: "x" }]);
    expect(node.record.map((signal) => signal && (JSON.parse(signal) as { t: string }).t)).toEqual(["h", null, "a"]);
  });

  it("declined on another page after the clear went out: this page is told too", async () => {
    const { server, declined, other, base } = await calledBack();
    at(base + 5000);
    await server.handle(declined, setCallSignal("x", null));
    at(base + 8000);
    await server.handle(other, setCallSignal("x", hangUp()));
    expect(handled(declined)).toEqual([{ kind: "call-handled", linkId: "x" }]);
  });

  it("answered before the clear: told once, as before, and the clear tells nobody anything", async () => {
    const { server, declined, other, ts, base } = await calledBack();
    at(base + 3000);
    await server.handle(other, setCallSignal("x", answer(ts)));
    at(base + 5000);
    await server.handle(declined, setCallSignal("x", null));
    expect(handled(declined)).toEqual([{ kind: "call-handled", linkId: "x" }]);
    expect(handled(other)).toEqual([{ kind: "call-handled", linkId: "x" }]);
  });

  it("answered or declined again on the page that declined: the others are told, as for any call", async () => {
    for (const again of ["a", "h"]) {
      const { server, declined, other, ts, base } = await calledBack();
      at(base + 3000);
      await server.handle(declined, setCallSignal("x", again === "a" ? answer(ts) : hangUp()));
      expect(handled(other)).toEqual([{ kind: "call-handled", linkId: "x" }, { kind: "call-handled", linkId: "x" }]);
    }
  });

  it("rung out on every page: forgotten, so a page opened after does not ring it", async () => {
    const { server, declined, other, base } = await calledBack();
    at(base + 5000);
    await server.handle(declined, setCallSignal("x", null));
    at(base + 61_000);
    await server.handle(declined, setCallSignal("x", null));
    await server.handle(other, setCallSignal("x", null));
    expect(handled(declined)).toEqual([]);
    expect(handled(other)).toEqual([{ kind: "call-handled", linkId: "x" }]);
    expect(await stillRings(server)).toBe(false);
  });

  it("forgotten once the contact hangs up", async () => {
    const { server, node, declined, base } = await calledBack();
    at(base + 5000);
    await server.handle(declined, setCallSignal("x", null));
    node.events.onCallSignal("x", hangUp());
    expect(await stillRings(server)).toBe(false);
  });

  it("a clear long after the page's hang-up is no longer its: one that rings out forgets the call", async () => {
    // The page's own clear never went out (its chat closed first): its ring-out a minute later is the call's end.
    const { server, declined, base } = await calledBack();
    at(base + 61_000);
    await server.handle(declined, setCallSignal("x", null));
    expect(await stillRings(server)).toBe(false);
  });

  it("a hang-up is cleared once: the page's next clear is no longer that one's", async () => {
    const { server, declined, base } = await calledBack();
    at(base + 5000);
    await server.handle(declined, setCallSignal("x", null));
    at(base + 10_000);
    await server.handle(declined, setCallSignal("x", null));
    expect(await stillRings(server)).toBe(false);
  });

  it("another page's clear, or one in another chat, is not this page's hang-up's", async () => {
    const { server, node, declined, other, base } = await calledBack();
    node.events.onCallSignal("y", offer());
    at(base + 5000);
    await server.handle(other, setCallSignal("x", null));
    await server.handle(declined, setCallSignal("y", null));
    const late = client();
    server.attach(late);
    await flush();
    expect(late.signals()).toEqual([]);
  });
});
