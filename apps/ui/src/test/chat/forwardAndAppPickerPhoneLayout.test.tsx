import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { Route, Routes } from "react-router-dom";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { AppChatPicker } from "../../components/apps/AppChatPicker";
import { ForwardDialog } from "../../components/chat/ForwardDialog";
import { saveSession } from "../../lib/storage";
import type { ChatMessage, ChatSession } from "../../lib/types";
import { engineState, fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, chat.forward, apps.page

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const chess: InstalledAppView = {
  ref: `${KEY}/chess`, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess",
  tagline: "Play chess", version: "1.2.0", sequence: 7, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4",
  permissions: ["chat"], view: "chat", from: "https://example.com/app.ghostlyapp",
  icon: false, installedAt: 1, updatedAt: 1, run: { status: "ok" }, listedBy: [], unknownPublisher: false,
};

const msg: ChatMessage = { id: "m1", text: "hello", sender: "peer", timestamp: 1_700_000_000_000 };

beforeEach(() => {
  saveSession({
    id: "chat-ana", mySeedB64: "s", peerPubKeyB64: "peer-ana", encKeyB64: "e",
    nick: "Ana", profile: "paired-chat/1", createdAt: 1,
    messages: [{ id: "x", text: "hi", sender: "peer", timestamp: 3_000 }],
  } as unknown as ChatSession);
  fakeEngine.setState(engineState({
    links: [linkView({ id: "link-ana", peerPubKeyZ32: "peer-ana", profile: "paired-chat/1" })],
  }));
});

describe("ForwardDialog and AppChatPicker phone keyboard and cutout layout", () => {
  it("gives ForwardDialog safe-area horizontal width, dialog scroll fallback, and a 56 px minimum list floor when rows are shown", () => {
    renderApp(<ForwardDialog from="link-other" messages={[msg]} onClose={() => {}} />);
    const dialog = screen.getByTestId("forward-dialog");
    expect(dialog).toHaveClass(
      "overflow-y-auto",
      "w-[calc(100%_-_2_*_max(1rem,env(safe-area-inset-left),env(safe-area-inset-right)))]",
    );
    expect(dialog).not.toHaveClass("w-[calc(100%_-_2rem)]");

    const row = screen.getByTestId("forward-target");
    const listWrap = row.closest("ul")!.parentElement!;
    expect(listWrap).toHaveClass("min-h-14", "overflow-y-auto");
    expect(listWrap).not.toHaveClass("min-h-0");
  });

  it("gives AppChatPicker a 56 px minimum list floor when chats are shown and drops the home-indicator bottom inset while the keyboard is up", () => {
    renderApp(
      <Routes>
        <Route path="/apps" element={<AppChatPicker app={chess} onClose={() => {}} />} />
      </Routes>,
      { route: "/apps" },
    );
    const picker = screen.getByTestId("app-chat-picker");
    expect(picker).toHaveClass(
      "pb-[calc(1.25rem+env(safe-area-inset-bottom))]",
      "[[data-keyboard=true]_&]:pb-5",
    );

    const row = screen.getByTestId("app-chat-picker-chat");
    const listWrap = row.closest("ul")!.parentElement!;
    expect(listWrap).toHaveClass("min-h-14", "overflow-y-auto");
    expect(listWrap).not.toHaveClass("min-h-0");
  });
});
