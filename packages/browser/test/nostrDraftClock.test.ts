// covers: nostr.social.publish
import "fake-indexeddb/auto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { NostrSocial, type NostrSocialHost } from "../src/engine/nostrSocial";
import type { NostrSocialSettings } from "../src/nostr/types";
import { nodeSocket, TestNostrRelay } from "./helpers/nostrRelay";

/**
 * A publish draft lives 10 minutes in memory. Its age is counted on the monotonic clock, so a device clock set
 * back does not keep it signable for hours, and a clock set forward does not refuse it the moment it is signed.
 */

const bob = generateSecretKey();
const B = getPublicKey(bob);
const MIN = 60_000, HOUR = 60 * MIN;
const T0 = new Date("2026-06-01T12:00:00Z").getTime();

function bobsEngine(relay: TestNostrRelay, monotonic?: () => number) {
  const host: NostrSocialHost = {
    settings: () => ({ relays: [relay.url], autoLoadProfiles: false, publish: true }) as NostrSocialSettings,
    online: () => true,
    emit: vi.fn(),
    ownSubjects: () => [B],
    contactSubjects: () => [],
    linkIds: () => [],
    readContacts: () => undefined,
    writeContacts: async () => {},
    setDisplay: async () => {},
    makeSocket: nodeSocket,
    monotonic,
  };
  const engine = new NostrSocial(host);
  const held = () => (engine as unknown as { drafts: Map<string, unknown> }).drafts.size;
  return { engine, held };
}

describe("Nostr publish drafts and the device clock", () => {
  const relay = new TestNostrRelay();
  beforeAll(async () => { await relay.listen(); });
  afterAll(async () => { await relay.close(); });
  afterEach(() => { vi.useRealTimers(); });

  const note = (engine: NostrSocial, content: string) => engine.draft({ subject: B, action: "note", content });
  const sign = (engine: NostrSocial, draft: Awaited<ReturnType<typeof note>>) =>
    engine.publish({ draftId: draft.draftId, event: finalizeEvent(draft.template, bob) });

  it("a clock set forward 1 h: the draft still publishes within its 10 minutes, and is refused after them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const mono = { t: 1_000 };
    const { engine } = bobsEngine(relay, () => mono.t);
    const first = await note(engine, "forward one");
    vi.setSystemTime(T0 + HOUR);
    mono.t += MIN;
    const before = relay.published.length;
    const result = await sign(engine, first);
    expect(result.accepted).toEqual([relay.url]);
    expect(relay.published.length).toBe(before + 1);

    const second = await note(engine, "forward two");
    vi.setSystemTime(T0 + 2 * HOUR);
    mono.t += 10 * MIN + 1;
    await expect(sign(engine, second)).rejects.toThrow(/too old/);
    expect(relay.published.length).toBe(before + 1);
  });

  it("a clock set back 1 h: the draft is refused after its 10 monotonic minutes, not published late", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const mono = { t: 1_000 };
    const { engine } = bobsEngine(relay, () => mono.t);
    const draft = await note(engine, "back one hour");
    // Back 1 h, then 50 minutes pass: the wall clock still reads 10 minutes before the draft was made.
    vi.setSystemTime(T0 - HOUR + 50 * MIN);
    mono.t += 50 * MIN;
    const before = relay.published.length;
    await expect(sign(engine, draft)).rejects.toThrow(/too old/);
    expect(relay.published.length).toBe(before);
  });

  it("a small step back inside the 10 minutes: the draft still publishes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const mono = { t: 1_000 };
    const { engine } = bobsEngine(relay, () => mono.t);
    const draft = await note(engine, "back five minutes");
    vi.setSystemTime(T0 - 5 * MIN);
    mono.t += 2 * MIN;
    expect((await sign(engine, draft)).accepted).toEqual([relay.url]);
  });

  it("making a draft drops the ones past 10 monotonic minutes, whatever the wall clock did", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const mono = { t: 1_000 };
    const { engine, held } = bobsEngine(relay, () => mono.t);
    const old = await note(engine, "old");
    vi.setSystemTime(T0 - HOUR);
    mono.t += 11 * MIN;
    const fresh = await note(engine, "fresh");
    expect(held()).toBe(1);
    await expect(sign(engine, old)).rejects.toThrow(/too old/);

    // A step forward drops nothing that is still young on the monotonic clock.
    vi.setSystemTime(T0 + HOUR);
    mono.t += MIN;
    await note(engine, "after the step forward");
    expect(held()).toBe(2);
    expect((await sign(engine, fresh)).accepted).toEqual([relay.url]);
  });

  it("with no clock given, drafts age by performance.now(), not by Date", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(T0);
    const { engine } = bobsEngine(relay);
    const first = await note(engine, "default clock one");
    vi.setSystemTime(T0 + HOUR); // moves Date only
    expect((await sign(engine, first)).accepted).toEqual([relay.url]);
    const second = await note(engine, "default clock two");
    vi.advanceTimersByTime(10 * MIN + 1); // moves both
    await expect(sign(engine, second)).rejects.toThrow(/too old/);
  });
});
