import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { replySnippet } from "@ghostly/core";
import { MessageBubble } from "../../components/MessageBubble";
import { PinnedBar } from "../../components/chat/PinnedBar";
import { isHiddenPlsEscrowProtocolMessage } from "../../lib/statusCards";
import { messageSnippet, quoteFor, replyIndex, type NameOf } from "../../lib/replies";
import type { ChatMessage } from "../../lib/types";
import { renderApp } from "../render";

// covers: chat.replies chat.pins
describe("an escrow protocol line the chat hides, where it is quoted or pinned", () => {
  /**
   * The chat hides an escrow's protocol lines (`isHiddenPlsEscrowProtocolMessage`) and the chat list names one
   * "🔒 Taproot Escrow". A contact's pin or reply naming one (another app, the CLI) showed its text instead: the summary
   * line and the frame's JSON, in the pinned bar and under the reply.
   */
  const WIRE = "E".repeat(22), OTHER = "F".repeat(22);
  const frame = JSON.stringify({ t: "escrow", v: 1, op: "escrow.cancel", id: "esc_valid01abcde", ts: 1_760_000_000_000, by: "buyer" });
  const line: ChatMessage = { id: `peer_${WIRE}`, sender: "peer", timestamp: 1_760_000_000_000, escrowProtocol: true,
    text: `🚫 Cancelled Taproot escrow esc_valid01abcde\n\`\`\`pls-escrow\n${frame}\n\`\`\`` };
  const names: NameOf = (from) => from === "me" ? "You" : from === "peer" ? "Alice" : undefined;

  it("is one the chat hides", () => {
    expect(isHiddenPlsEscrowProtocolMessage(line)).toBe(true);
  });

  it.each(["en", "fr"] as const)("reads as the chat list names it (%s)", (language) => {
    renderApp(<PinnedBar pin={{ id: WIRE, messageId: line.id } as never} index={replyIndex([line])} />, { language });
    const label = language === "en" ? "🔒 Taproot Escrow" : "🔒 Séquestre Taproot";
    expect(screen.getByTestId("pinned-snippet")).toHaveTextContent(label);
    expect(screen.getByTestId("pinned-snippet").textContent).not.toContain("escrow.cancel");
  });

  it("under a reply that names it", () => {
    const reply: ChatMessage = { id: `me_${OTHER}`, sender: "me", text: "ok", timestamp: 1_760_000_001_000,
      replyTo: { id: WIRE, snippet: replySnippet(line.text), from: "peer", messageId: line.id } };
    const quote = quoteFor(reply.replyTo!, replyIndex([line, reply]), names);
    expect(quote.snippet).toBe("🔒 Taproot Escrow");
    renderApp(<MessageBubble message={reply} peerPubKey="peer" quote={quote} />);
    expect(within(screen.getByTestId("message-quote")).getByTestId("reply-quote-snippet")).toHaveTextContent(/^🔒 Taproot Escrow$/);
  });

  it("one the contact edited, or sent with words of its own, still reads as written", () => {
    expect(messageSnippet({ ...line, edit: { seq: 1 } } as never)).toContain("Cancelled Taproot escrow");
    expect(messageSnippet({ ...line, escrowProtocol: false })).toContain("Cancelled Taproot escrow");
  });
});
