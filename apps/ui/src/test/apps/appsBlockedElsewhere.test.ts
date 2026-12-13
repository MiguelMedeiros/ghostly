import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatDeletedSince, registerRunningApp } from "../../lib/apps/open";
import { saveSession } from "../../lib/storage";
import { fakeEngine, linkView } from "../fakeEngine";

// covers: apps.view chat.paired.block

/*
 * A contact blocked on another device, while an app runs with them in a Desktop window and their chat is not loaded
 * here (the main window shows another chat): a Desktop window does not keep its chat loaded, so a stop in the chat's
 * page never ran, and the window kept saying Connected and waiting for them for good. The session sync stops it, from
 * the engine's state alone, as it does for a deleted chat.
 */

// The real sync (the setup stubs it out).
vi.unmock("@ghostly/browser/platform/sync");

const ANA = "a".repeat(52), BOB = "b".repeat(52);
const NOW = Date.now();
const links = (blocked: { ana?: boolean; bob?: boolean } = {}) => [
  linkView({ id: "link-ana", peerPubKeyZ32: ANA, profile: "paired-chat/1", ...(blocked.ana && { blocked: true }) } as never),
  linkView({ id: "link-bob", peerPubKeyZ32: BOB, profile: "paired-chat/1", ...(blocked.bob && { blocked: true }) } as never),
];
const unregister: (() => void)[] = [];
function running(linkId: string) {
  const stop = vi.fn();
  unregister.push(registerRunningApp({ ref: "k/chess", digest: "d", runAnyway: false, linkId, takeDown: () => {}, stop }));
  return stop;
}

beforeEach(async () => {
  saveSession({ id: "ana", profile: "paired-chat/1", mySeedB64: "seed-a", peerPubKeyB64: ANA, encKeyB64: "enc", messages: [], createdAt: NOW - 10_000 });
  saveSession({ id: "bob", profile: "paired-chat/1", mySeedB64: "seed-b", peerPubKeyB64: BOB, encKeyB64: "enc", messages: [], createdAt: NOW - 10_000 });
  fakeEngine.update({ links: links() });
  const { startSessionSync } = await import("@ghostly/browser/platform/sync");
  startSessionSync();
});
afterEach(() => { for (const off of unregister.splice(0)) off(); });

describe("a contact blocked on another device, their chat not loaded here", () => {
  it("an app running with them (a Desktop window) stops; one with another contact goes on", () => {
    const ana = running("link-ana"), bob = running("link-bob");
    fakeEngine.update({ links: links({ ana: true }) });
    expect(ana).toHaveBeenCalledTimes(1);
    expect(bob).not.toHaveBeenCalled();
  });

  it("an open still on its way with them never starts", () => {
    const deleted = chatDeletedSince("link-ana");
    fakeEngine.update({ links: links({ ana: true }) });
    expect(deleted()).toBe(true);
  });

  it("an app started while they were blocked stops at the next state too", () => {
    fakeEngine.update({ links: links({ ana: true }) });
    const ana = running("link-ana");
    fakeEngine.update({ links: links({ ana: true, bob: false }) });
    expect(ana).toHaveBeenCalledTimes(1);
  });

  it("unblocked, an app opened with them again goes on", () => {
    fakeEngine.update({ links: links({ ana: true }) });
    fakeEngine.update({ links: links() });
    const ana = running("link-ana");
    const opening = chatDeletedSince("link-ana");
    fakeEngine.update({ links: links() });
    expect(ana).not.toHaveBeenCalled();
    expect(opening()).toBe(false);
  });
});
