// covers: app.mobile-layout, invite.link, push.wake.call
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Root } from "../../Root";
import { saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * A notice at the top of the window (`.top-notice`: a link that could not be used, a chat not stored, waking a contact
 * for a call) is centred and as wide as its words up to the window less 1rem a side. On a phone on its side
 * (844x390, cutouts 47px a side) a notice two lines long ran from x=16 to 828, its words under the notch and the
 * rounded corner: it keeps the larger side inset on both sides, as Backup's centred panel does (BackupProgress.tsx).
 * Its two buttons take a thumb's 44px on a phone, drawn as before (`.tap-target`, index.css): the closable notice's
 * × (32px) and the waking notice's Cancel (a 20px line, the only way to stop waking the contact).
 * happy-dom has no `env()` and lays nothing out: this reads the rule and the classes.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const CSS = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rule = (selector: string) => CSS.match(new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")} \\{([^}]*)\\}`, "m"))?.[1] ?? "";

afterEach(() => { window.location.hash = ""; });

const PEER = "peer".padEnd(52, "p");

describe("a notice at the top of the window on a phone", () => {
  it("keeps the larger side inset on both sides of its width, below the status bar as before", () => {
    const notice = rule(".top-notice");
    expect(notice).toMatch(/max-width:\s*calc\(100% - 2 \* max\(1rem, env\(safe-area-inset-left\), env\(safe-area-inset-right\)\)\);/);
    expect(notice).not.toMatch(/max-width:\s*calc\(100% - 2rem\)/);
    expect(notice).toMatch(/top:\s*calc\(0\.75rem \+ env\(safe-area-inset-top\)\);/);
    expect(notice).toMatch(/left:\s*50%;/);
  });

  it("a link that could not be used: its × takes a 44px tap, drawn 32px as before", async () => {
    window.location.hash = "#ghostly1nothing";
    render(<Root />);
    await screen.findByTestId("invite-link-invalid");
    const close = screen.getByTestId("invite-link-invalid-close");
    expect(close.closest(".top-notice")).not.toBeNull();
    expect(close).toHaveClass("tap-target", "h-8", "w-8");
  });

  it.each(["en", "ar"] as const)("waking a contact for a call: Cancel takes a 44px tap (%s)", async (language) => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
    const { user, engine } = renderApp(<Chat sessionId="chat-1" onCallChange={vi.fn()} callLayer={null} visible />, { language });
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("wakeForCall", () => true);
    act(() => engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "connecting" }, dataLink: "idle", peerWakes: true } as never)] }));
    await user.click(await screen.findByTestId("call-audio"));
    const notice = await screen.findByTestId("wake-call");
    expect(notice).toHaveClass("top-notice");
    expect(screen.getByTestId("wake-call-cancel")).toHaveClass("tap-target");
  });
});
