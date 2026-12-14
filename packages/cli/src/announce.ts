import type { GhostlyNode } from "@ghostly/browser/engine/node";
import type { EventHub } from "./events";

/**
 * What the app's chat screen does by itself, done here for a profile no screen shows (apps/ui/src/hooks/useChat.ts): the side
 * that joined says "👋 <name> joined" once the chat first goes live, and the side that invited answers once. Contacts
 * see the bot arrive as they see a person; each is said once per chat, across restarts.
 */
export function announceJoins(hub: EventHub, node: GhostlyNode): () => void {
  const say = (chat: string) => {
    if (hub.said(chat, "join")) return;
    hub.markSaid(chat, "join");
    const nick = node.getSettings().nick?.trim();
    void node.sendMessage({ linkId: chat, text: nick ? `👋 ${nick} joined` : "👋 joined" }).catch(() => {});
  };
  return hub.onEvent((event) => {
    const chat = event.chat as string | undefined;
    // Only these two may say it: the engine's state costs ~3 ms with 300 chats, and every message, typing and app frame
    // names a chat.
    const live = event.type === "chat.connection" && event.live;
    if (!chat || !(live || event.type === "chat.joined") || hub.said(chat, "join")) return;
    // That chat's view alone: a chat whose join is never said (no name yet, or its contact's never came) built every
    // chat's view each time it went live, every chat once at a daemon's start (30-80 ms a build at 2,000 chats).
    const link = node.chatView(chat);
    if (!link?.profile) return;
    // The joiner once its first pairing is live; the other side when a notice arrives (said once either way).
    if (live && link.pairingProgress?.role === "joiner") say(chat);
    else if (event.type === "chat.joined") say(chat);
  });
}
