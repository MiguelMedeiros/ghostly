import type { LinkView } from "@ghostly/browser/shared/types";
import { describe, expect, it } from "vitest";
import { chatDetailsJson, chatJson } from "../src/views";

// covers: headless.chat

const link = (fields: Partial<LinkView> = {}) => ({ id: "c", peerPubKeyZ32: "pc", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", textDelivery: "dht", deliveryMode: "dht", ...fields }) as unknown as LinkView;
const progress = (stage: string) => ({ role: "inviter", stage, since: 1, startedAt: 1, attempt: 1 });

describe("a chat's pairing stage in chat show and chat list", () => {
  it("is null on a paired chat that went down, as on one paired before a restart", () => {
    // Found in a bug hunt: the engine keeps the last stage after the pairing ends, so a chat whose contact stopped read
    // `live: false, stage: "live"`, and the same chat on a daemon restarted since read `stage: null`.
    const down = link({ pairing: { status: "connecting" }, pairingProgress: progress("live") } as Partial<LinkView>);
    expect(chatJson(down)).toMatchObject({ live: false, pairing: "connecting", stage: null });
    expect(chatDetailsJson(down)).toMatchObject({ stage: null, progress: { stage: "live" } });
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
