import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageDetailsView } from "@ghostly/browser/shared/types";
import { MessageBubble } from "../../components/MessageBubble";
import { servicesPlatform } from "../../lib/platform";
import type { ChatMessage } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.paired.delete-message, chat.paired.message-details, app.accessibility, app.mobile-layout

/**
 * On a 375 px phone at 200% text, in French, a message's Delete question kept Annuler and Supprimer on one line that
 * never wrapped (Annuler started 16 px past the screen's start edge), and the Details footer's "Tout copier en JSON"
 * ran past the screen's end while squeezing the keys hint beside it. Both rows wrap now, as the group questions' do:
 * the second button (or the copy button) goes under the first once both no longer fit, and stays at the end edge.
 */
const message = (patch: Partial<ChatMessage> = {}): ChatMessage => ({ id: "me_abc", text: "hello", sender: "me", timestamp: 1_700_000_000_000, delivery: "delivered", ...patch });

const view = (): MessageDetailsView => ({
  message: { id: "me_abc", wireId: "wireidwireidwireidwire", linkId: "link-1", sender: "me", timestamp: 1_700_000_000_000, via: "datalink", delivery: "delivered", kind: "text", textBytes: 5 },
  details: {
    sends: [{ at: 1_700_000_000_100, path: "webrtc/1", relayed: false, rttMs: 12, result: "sent" }], attempts: 1,
    sentAt: 1_700_000_000_100, receiptAt: 1_700_000_000_142,
    wire: { frame: "paired-message", protocol: "chat/1", plaintextBytes: 5, wireBytes: 61 },
  },
  link: { id: "link-1", profile: "paired-chat/1", myKey: "mykeyz32".repeat(6) + "myke", peerKey: "peerkeyz32".repeat(5) + "pe", verified: true, transportNow: "webrtc/1", relayedNow: false, rttNowMs: 12 },
});

/** The elements share one parent row, and it wraps. */
function wrapsTogether(...elements: HTMLElement[]) {
  const rows = new Set(elements.map((element) => element.parentElement!));
  expect(rows.size).toBe(1);
  expect([...rows][0]).toHaveClass("flex", "flex-wrap");
}

beforeEach(() => {
  fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer" })] });
  vi.spyOn(servicesPlatform!, "getFile").mockResolvedValue(null);
});

describe("a message's Delete question and Details footer wrap at a larger text size", () => {
  it.each([["Delete message", "message-delete"], ["Delete for everyone", "message-delete-everyone"]])("%s: Cancel and Delete", async (_, item) => {
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onDelete={() => {}} onDeleteForEveryone={() => {}} />);
    await user.click(screen.getByTestId("message-options"));
    await user.click(within(screen.getByTestId("message-menu")).getByTestId(item));
    const menu = screen.getByTestId("message-delete-menu");
    wrapsTogether(within(menu).getByRole("button", { name: "Cancel" }), within(menu).getByTestId("message-delete-confirm"));
    expect(within(menu).getByTestId("message-delete-confirm").parentElement).toHaveClass("justify-end");
  });

  it("Details: the keys hint and Copy all as JSON", async () => {
    fakeEngine.on("messageDetails", () => view());
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onDelete={() => {}} />);
    await user.click(screen.getByTestId("message-options"));
    await user.click(within(screen.getByTestId("message-menu")).getByTestId("message-details"));
    const panel = await screen.findByTestId("message-details");
    const copy = within(panel).getByTestId("message-details-copy-all");
    wrapsTogether(within(panel).getByTestId("message-details-keys-hint"), copy);
    // Alone on its line it keeps to the end edge, where it sits beside the hint.
    expect(copy).toHaveClass("ms-auto");
  });
});
