import { act } from "@testing-library/react";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { DeleteChatDialog } from "../../components/DeleteChatDialog";
import { IncomingCallNotification } from "../../components/IncomingCallNotification";
import { renderApp } from "../render";

// covers: calls.audio

/**
 * A call that rings while a <dialog> is open (Delete chat?, Forward, New group): the dialog is modal, so a browser
 * makes everything outside it inert, and a ringing card of plain elements took no click and no focus until the dialog
 * was closed. The card is a modal dialog of its own, over it: the dialog under it stays as it was (a ring is no
 * Close), the card has the focus, and once it stops ringing the focus goes back into the dialog, to what had it.
 */
function Chat({ ringing, onClose, onConfirm = vi.fn() }: { ringing: boolean; onClose?: () => void; onConfirm?: () => void }) {
  const [asking, setAsking] = useState(false);
  const options = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={options} onClick={() => setAsking(true)}>Options</button>
      {asking && <DeleteChatDialog name="Casper" onClose={() => { onClose?.(); setAsking(false); }} onConfirm={onConfirm} />}
      {ringing && (
        <IncomingCallNotification peerName="Casper" hasVideo={false}
          onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />
      )}
    </>
  );
}

describe("a call that rings over an open dialog", () => {
  it("opens over the dialog and leaves it open, and the card has the focus", async () => {
    const onClose = vi.fn();
    const view = renderApp(<Chat ringing={false} onClose={onClose} />);
    await view.user.click(view.getByRole("button", { name: "Options" }));
    expect(view.getByRole("button", { name: /cancel/i })).toHaveFocus();
    const asking = document.querySelector("dialog[open]");
    expect(asking).not.toBeNull();

    await act(async () => view.rerender(<Chat ringing onClose={onClose} />));
    await act(async () => { await new Promise((done) => setTimeout(done)); });

    expect(onClose).not.toHaveBeenCalled();
    expect(asking).toHaveProperty("open", true);
    const card = view.getByRole("alertdialog");
    expect(card.tagName).toBe("DIALOG");
    expect(card).toHaveProperty("open", true);
    expect(card).toHaveFocus();
    // Escape over it closes neither the card nor the question under it.
    await view.user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    expect(card).toHaveProperty("open", true);
    expect(card).toHaveFocus();
    // Tab and Shift+Tab go round the card's own buttons, never into the question under it.
    for (let i = 0; i < 4; i++) {
      await view.user.tab();
      expect(card.contains(document.activeElement)).toBe(true);
    }
    for (let i = 0; i < 4; i++) {
      await view.user.tab({ shift: true });
      expect(card.contains(document.activeElement)).toBe(true);
    }
  });

  it("once it stops ringing, gives the focus back into the dialog, and nothing in it is pressed", async () => {
    const onConfirm = vi.fn();
    const view = renderApp(<Chat ringing={false} onConfirm={onConfirm} />);
    await view.user.click(view.getByRole("button", { name: "Options" }));
    await act(async () => view.rerender(<Chat ringing onConfirm={onConfirm} />));
    await act(async () => { await new Promise((done) => setTimeout(done)); });

    await act(async () => view.rerender(<Chat ringing={false} onConfirm={onConfirm} />));
    expect(view.getByRole("button", { name: /cancel/i })).toHaveFocus();
    expect(document.querySelector("dialog[open]")).not.toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
