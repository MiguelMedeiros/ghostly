// covers: calls.group.p2p
import { describe, expect, it } from "vitest";
import { createIdentity, P2P_CALL_TTL_MS, type P2PCallPresence } from "@ghostly/core";
import { GroupMeshCalls, type CallGroup } from "../src/engine/groupMeshCall";

describe("GroupMeshCalls across backward device clock steps", () => {
  it("releases a closed tab's call slot 30 s after its last heartbeat even when the device clock steps back by an hour", () => {
    let now = 10_000_000;
    const me = createIdentity().publicKeyZ32;
    const peer = createIdentity().publicKeyZ32;
    const emitted: string[] = [];
    const sent: P2PCallPresence[] = [];

    const calls = new GroupMeshCalls(
      {
        edges: () => new Map(),
        linkReady: () => true,
        sendOnLink: () => {},
        emit: (_link, groupId) => { if (groupId) emitted.push(groupId); },
        groupCallSignal: () => {},
        relayOnly: () => false,
      },
      () => now,
    );

    const group: CallGroup = {
      id: "0123456789abcdef0123456789abcdef",
      myKey: me,
      active: true,
      canSeal: true,
      member: (k) => k === me || k === peer,
      toAll: (m) => { sent.push(m); },
      toOne: () => true,
    };

    expect(calls.presence(group, { action: "join", sessionId: "tab-a-session", mic: true, camera: false, screen: false })).toBe(true);
    now += 10_000;
    expect(calls.presence(group, { action: "heartbeat", sessionId: "tab-a-session", mic: true, camera: false, screen: false })).toBe(true);

    // Clock steps back by an hour, the engine's periodic tick observes the new clock, and Tab A closes without a leave.
    now -= 60 * 60_000;
    calls.tick();
    // Within 20 s of the step, Tab B is still refused:
    now += 20_000;
    expect(calls.presence(group, { action: "join", sessionId: "tab-b-session", mic: true, camera: false, screen: false })).toBe(false);

    // Once 30 s total have elapsed since Tab A's last heartbeat, tick() expires Tab A and Tab B can join:
    now += P2P_CALL_TTL_MS - 20_000 + 100;
    calls.tick();
    expect(calls.view(group)).toBeUndefined();
    expect(calls.presence(group, { action: "join", sessionId: "tab-b-session", mic: true, camera: false, screen: false })).toBe(true);
    expect(calls.view(group)?.here).toEqual({ sessionId: "tab-b-session" });
    // Sequence numbers on the wire stay valid non-negative safe integers after the step:
    expect(sent.at(-1)!.seq).toBeGreaterThan(0);
  });
});
