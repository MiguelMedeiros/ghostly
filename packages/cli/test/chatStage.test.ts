import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { EventHub, type GhostlyEvent } from "../src/events";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatDetailsJson, chatJson } from "../src/views";
import { chatViewOf } from "./support/chatView";
// covers: headless.chat, headless.events

/**
 * `stage` is the first pairing's, while it is under way, and `progress` in `chat show` the engine's while it says
 * something of the chat now. The engine keeps it at `live` for the rest of the run once the pairing opened a session:
 * after the contact's daemon stopped, `chat show` and `chat list` read `"live":false` beside `"stage":"live"` until this
 * daemon restarted, which reads `"stage":null`.
 */
const paired = { id: "chat-one", label: "bob", peerPubKeyZ32: "pbob", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", peerParticipationKey: "k" };
const progress = (stage: string) => ({ role: "joiner", stage, since: 5, startedAt: 1, attempt: 1, ...(stage === "live" ? { transport: "webrtc/1" } : {}) });
/** The session the pairing opened, up. */
const up = { textDelivery: "stream", dataLink: "open", pairing: { status: "ready", transport: "webrtc/1" } };
/** That session ended: the chat is back on the DHT, dialling again. */
const down = { textDelivery: "dht", dataLink: "closed", pairing: { status: "connecting" } };

function fake(fields: Record<string, unknown>): ApiContext {
  const link = { ...paired, ...fields } as unknown as LinkView;
  const node = { chatView: chatViewOf, getState: () => ({ links: [link], groups: [], settings: {}, transport: {} }) as unknown as EngineState };
  return { runtime: { server: { node }, paths: { name: "default", dir: "/nonexistent" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
}

const shown = async (fields: Record<string, unknown>) => {
  const ctx = fake(fields);
  const show = await callApi(ctx, "chat.get", { chat: "bob" }) as { live: boolean; stage: unknown; progress: unknown };
  const { chats } = await callApi(ctx, "chat.list", {}) as { chats: { stage: unknown }[] };
  return { live: show.live, stage: show.stage, progress: show.progress === null ? null : (show.progress as { stage: string }).stage, listed: chats[0]!.stage };
};

describe("a chat's pairing stage", () => {
  it("is null once the session the pairing opened ended, as after a restart, never live beside live: false", async () => {
    expect(await shown({ ...down, pairingProgress: progress("live") })).toEqual({ live: false, stage: null, progress: null, listed: null });
    // After a restart the engine keeps no progress for a paired chat: the same.
    expect(await shown({ ...down })).toEqual({ live: false, stage: null, progress: null, listed: null });
  });

  it("is null once the pairing got to live, whose progress says live while that session is, and says every stage of a pairing under way", async () => {
    expect(await shown({ ...up, pairingProgress: progress("live") })).toEqual({ live: true, stage: null, progress: "live", listed: null });
    for (const stage of ["resolving", "knocking", "connecting", "on-dht", "failed"]) {
      expect(await shown({ ...down, peerParticipationKey: undefined, pairingProgress: progress(stage) })).toEqual({ live: false, stage, progress: stage, listed: stage });
    }
  });
});

const link = (fields: Partial<LinkView> = {}) => ({ id: "c", peerPubKeyZ32: "pc", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", textDelivery: "dht", deliveryMode: "dht", ...fields }) as unknown as LinkView;

describe("a chat's pairing stage in chat show and chat list", () => {
  it("is null on a paired chat that went down, as on one paired before a restart", () => {
    // Found in a bug hunt: the engine keeps the last stage after the pairing ends, so a chat whose contact stopped read
    // `live: false, stage: "live"`, and the same chat on a daemon restarted since read `stage: null`.
    const gone = link({ pairing: { status: "connecting" }, pairingProgress: progress("live") } as Partial<LinkView>);
    expect(chatJson(gone)).toMatchObject({ live: false, pairing: "connecting", stage: null });
    expect(chatDetailsJson(gone)).toMatchObject({ stage: null, progress: null });
    expect(chatJson(link({ pairing: { status: "connecting" } } as Partial<LinkView>)).stage).toBeNull();
    const live = link({ textDelivery: "stream", deliveryMode: "stream", dataLink: "open", pairing: { status: "ready", transport: "webrtc/1" }, pairingProgress: progress("live") } as Partial<LinkView>);
    expect(chatJson(live)).toMatchObject({ live: true, stage: null });
    // A `ready` pairing is over whatever stage the engine kept.
    expect(chatJson(link({ pairing: { status: "ready" }, pairingProgress: progress("on-dht") } as Partial<LinkView>)).stage).toBeNull();
  });

  it("is null on a chat paired over the DHT, whose engine stage stays on-dht, as after a restart", () => {
    // The engine pins the contact on its first DHT envelope and keeps `on-dht` (`knocking` in the pin grace); a
    // daemon restarted since has no progress at all.
    for (const stage of ["on-dht", "knocking"]) {
      const pinned = link({ peerParticipationKey: "kp", pairing: { status: "connecting" }, pairingProgress: progress(stage) } as Partial<LinkView>);
      expect(chatJson(pinned).stage).toBeNull();
    }
    expect(chatJson(link({ peerParticipationKey: "kp", pairing: { status: "connecting" } } as Partial<LinkView>)).stage).toBeNull();
  });

  it("says how far the first pairing got while it is under way", () => {
    expect(chatJson(link({ pairing: { status: "connecting" }, pairingProgress: progress("waiting") } as Partial<LinkView>)).stage).toBe("waiting");
    expect(chatJson(link({ pairing: { status: "connecting" }, pairingProgress: progress("on-dht") } as Partial<LinkView>)).stage).toBe("on-dht");
    expect(chatJson(link({ pairing: { status: "connecting" }, pairingProgress: progress("knocking") } as Partial<LinkView>)).stage).toBe("knocking");
  });
});

describe("chat.pairing", () => {
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ghostly-stage-"));
    await openPersistentIndexedDb(join(dir, "db"));
  });

  it("is said once when the pairing goes live, not again when its session ends or a later one opens", async () => {
    const h = new EventHub(join(dir, "stage.jsonl"), () => 1000, "stage.jsonl");
    await h.open();
    const events: GhostlyEvent[] = [];
    h.onEvent((e) => events.push(e));
    const state = (fields: Record<string, unknown>) => ({ links: [{ ...paired, ...fields }], groups: [], settings: {}, transport: {} }) as unknown as EngineState;
    h.baseline(state({ ...down, pairingProgress: progress("connecting") }), new Map());
    for (const fields of [up, down, up]) h.sink.post({ kind: "state", state: state({ ...fields, pairingProgress: progress("live") }) });
    expect(events.filter((e) => e.type === "chat.pairing").map((e) => (e as unknown as { stage: string }).stage)).toEqual(["live"]);
    expect(events.filter((e) => e.type === "chat.connection").map((e) => (e as unknown as { live: boolean }).live)).toEqual([true, false, true]);
  });
});
