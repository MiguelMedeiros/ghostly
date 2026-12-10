import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { FEEDBACK_KEPT } from "../src/engine/nodeTypes";
import type { StoredPayment } from "../src/shared/types";
// covers: payments.chat.review

const nodes: GhostlyNode[] = [];
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown(); });

it("a payment's paid, failed or request sound plays once a run, however many other sounds came since", async () => {
  const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
  const node = new GhostlyNode(events, { automaticWallets: false });
  nodes.push(node);
  const desk = node["walletOps"].desk as unknown as { payments: Map<string, StoredPayment>; host: { onChange(): void } };
  const made = { linkId: "chat-a", amount: 10, createdAt: Date.now() + 1, method: "cashu" };
  desk.payments.set("paid", { ...made, id: "paid", kind: "payment", direction: "out", state: "settled" } as StoredPayment);
  desk.payments.set("failed", { ...made, id: "failed", kind: "payment", direction: "out", state: "failed" } as StoredPayment);
  desk.payments.set("asked", { ...made, id: "asked", kind: "request", direction: "in", state: "pending" } as StoredPayment);
  const heard = () => events.onAttention.mock.calls.map(([event]) => event.id as string).filter((id) => !id.startsWith("message:"));

  desk.host.onChange();
  desk.host.onChange();
  expect(heard()).toEqual(["confirmed:paid", "cue:failed:failed", "cue:request:asked"]);
  // A day in busy chats: more sounds than the engine keeps to hear each fact once, then any payment changes.
  for (let n = 0; n < FEEDBACK_KEPT; n++) node.feedback("message", `chat-b:m${n}`, "chat-b");
  desk.host.onChange();
  expect(heard()).toEqual(["confirmed:paid", "cue:failed:failed", "cue:request:asked"]);

  // A payment that changes later in the run is still heard, once.
  desk.payments.set("paid-later", { ...made, id: "paid-later", kind: "payment", direction: "out", state: "settled" } as StoredPayment);
  desk.host.onChange();
  desk.host.onChange();
  expect(heard()).toEqual(["confirmed:paid", "cue:failed:failed", "cue:request:asked", "confirmed:paid-later"]);
});
