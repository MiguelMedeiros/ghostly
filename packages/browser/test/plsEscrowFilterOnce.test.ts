// covers: payments.escrow.engine
import { describe, expect, it, vi } from "vitest";
import { formatPlsEscrowBlock } from "../src/engine/escrowOps";
import { isHiddenPlsEscrowProtocolMessage } from "../src/shared/plsEscrowFilter";
import type { StoredMessage } from "../src/shared/types";

// Counts the frame checks the filter makes: each verifies the frame's signatures (2-3 ms for a proposal), and a chat
// with escrow frames is filtered at every open, row rebuild and unread count.
const counter = vi.hoisted(() => ({ parsed: 0 }));
vi.mock("@ghostly/core", async (importOriginal) => {
  const m = await importOriginal<typeof import("@ghostly/core")>();
  const parseEscrowFrame = ((...a: Parameters<typeof m.parseEscrowFrame>) => {
    counter.parsed++;
    return m.parseEscrowFrame(...a);
  }) as typeof m.parseEscrowFrame;
  return { ...m, parseEscrowFrame };
});

function frameRow(i: number): StoredMessage {
  const id = `esc_once${String(i).padStart(6, "0")}`;
  const frame = { t: "escrow", v: 1, op: "escrow.cancel", id, ts: 1_760_000_000_000 + i, by: "buyer" } as const;
  const text = formatPlsEscrowBlock(frame, `🚫 Cancelled Taproot escrow ${id}`);
  return { id: `m${i}`, linkId: "link-1", sender: "peer", text, timestamp: 10 + i, escrowProtocol: true } as StoredMessage;
}

describe("plsEscrowFilter: each escrow frame is checked once, not at every filter pass", () => {
  it("200 frames filtered 5 times (open, rebuilds, unread counts): 200 frame checks, the same answers", () => {
    const rows = Array.from({ length: 200 }, (_, i) => frameRow(i));
    counter.parsed = 0;
    const passes = Array.from({ length: 5 }, () => rows.map((m) => isHiddenPlsEscrowProtocolMessage(m)));
    for (const pass of passes) expect(pass.every(Boolean)).toBe(true);
    expect(counter.parsed).toBe(200);
  });

  it("a frame that fails its check keeps failing, and is not checked again", () => {
    const row = frameRow(999);
    const broken = { ...row, text: row.text.replace('"by":"buyer"', '"by":"nobody"') };
    counter.parsed = 0;
    expect(isHiddenPlsEscrowProtocolMessage(broken)).toBe(false);
    expect(isHiddenPlsEscrowProtocolMessage(broken)).toBe(false);
    expect(counter.parsed).toBe(1);
    expect(isHiddenPlsEscrowProtocolMessage(row)).toBe(true);
  });
});
