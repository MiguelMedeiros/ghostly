// covers: calls.group.p2p, app.accessibility
import { act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async (_command: string) => undefined) }));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({ ...await importOriginal<object>(), invoke: tauri.invoke }));

import { GroupCallView, type GroupCallParticipant, type GroupCallState } from "../../components/GroupCallView";
import { renderApp } from "../render";

/**
 * A call with no call node: a face that turns "Can't reach", or back to "Connecting..." once reached, is said in the
 * call's live line with the name (isolated, so a name in another direction keeps the sentence's order), once per
 * change. The first "Connecting..." of everyone at join is not read one by one, a redraw with nothing new says nothing,
 * and the same face lost a second time is said again.
 */

type Reach = GroupCallParticipant["reaching"];

function person(identity: string, reaching?: Reach): GroupCallParticipant {
  return { identity, name: identity[0]!.toUpperCase() + identity.slice(1), mic: true, camera: false, screen: false, speaking: false, tracks: {}, reaching };
}
const callOf = (reach: Record<string, Reach>): GroupCallState =>
  ({ local: person("me"), participants: Object.entries(reach).map(([id, r]) => person(id, r)), activeSpeaker: null });

/** Every text put into a live region (role=status/alert/log, aria-live) while `fn` runs. */
async function said(fn: () => Promise<void> | void): Promise<string[]> {
  const lines: string[] = [];
  const live = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest("[role=status],[role=alert],[role=log],[aria-live]:not([aria-live=off])");
  const obs = new MutationObserver((records) => {
    for (const r of records) {
      if (!live(r.target)) continue;
      const added = r.type === "characterData" ? [r.target] : [...r.addedNodes];
      for (const node of added) { const text = node.textContent?.trim(); if (text) lines.push(text); }
    }
  });
  obs.observe(document.body, { subtree: true, childList: true, characterData: true });
  await fn();
  await new Promise((r) => setTimeout(r, 0));
  obs.disconnect();
  return lines;
}

function mount(reach: Record<string, Reach>, language: "en" | "ar" = "en") {
  const handlers = { onToggleMic: vi.fn(), onToggleCamera: vi.fn(), onToggleScreen: vi.fn(), onLeave: vi.fn() };
  const view = (r: Record<string, Reach>) => <GroupCallView call={callOf(r)} groupName="Community" connected canShareScreen {...handlers} />;
  let r!: ReturnType<typeof renderApp>;
  const first = said(() => { r = renderApp(view(reach), { language }); });
  const to = (next: Record<string, Reach>) => said(async () => { await act(async () => { r.rerender(view(next)); }); });
  return { first, to };
}

describe("a face's reach is said in the call's live line", () => {
  it("says Can't reach and Connecting... with the name, once per change, and not at join", async () => {
    const call = mount({ ana: "connecting", bo: "connected" });
    expect(await call.first).toEqual(["Connected"]);
    expect(await call.to({ ana: "failed", bo: "connected" })).toEqual(["Can't reach ⁨Ana⁩"]);
    // Drawn again with nothing new: nothing is said.
    expect(await call.to({ ana: "failed", bo: "connected" })).toEqual([]);
    // Reached after all: the face's line goes, nothing to say.
    expect(await call.to({ ana: "connected", bo: "connected" })).toEqual([]);
    // Lost a second time: said again, though its words are the last line's.
    expect(await call.to({ ana: "failed", bo: "connected" })).toEqual(["Can't reach ⁨Ana⁩"]);
    // Reached, then its connection drops: the face says Connecting... again, and so does the live line.
    expect(await call.to({ ana: "connected", bo: "connected" })).toEqual([]);
    expect(await call.to({ ana: "connected", bo: "connecting" })).toEqual(["Connecting to ⁨Bo⁩..."]);
  });

  it("says several at once in one line, and a newcomer's first Connecting... only as joined", async () => {
    const call = mount({ ana: "connecting", bo: "connecting" });
    expect(await call.first).toEqual(["Connected"]);
    expect(await call.to({ ana: "failed", bo: "failed" })).toEqual(["Can't reach ⁨Ana⁩, ⁨Bo⁩"]);
    expect(await call.to({ ana: "failed", bo: "failed", cy: "connecting" })).toEqual(["Cy joined"]);
  });

  it("a call node's room, which reaches everyone, says no reach at all", async () => {
    const call = mount({ ana: undefined });
    expect(await call.first).toEqual(["Connected"]);
    expect(await call.to({ ana: undefined, bo: undefined })).toEqual(["Bo joined"]);
  });

  it("in Arabic, with the name isolated", async () => {
    const call = mount({ ana: "connecting", bo: "connected" }, "ar");
    expect(await call.first).toEqual(["متصل"]);
    expect(await call.to({ ana: "failed", bo: "connected" })).toEqual(["تعذّر الوصول إلى ⁨Ana⁩"]);
    expect(await call.to({ ana: "connected", bo: "connected" })).toEqual([]);
    expect(await call.to({ ana: "connecting", bo: "connected" })).toEqual(["جارٍ الاتصال بـ ⁨Ana⁩..."]);
  });
});
