import { createPairedChat } from "./pairedChat";

/** The chat New is making now (`startNewChat`). */
let making: Promise<string> | null = null;

/**
 * New chat, from any of its buttons, the app's menu or its keys: makes a chat (`createPairedChat`) and opens it with
 * `open`. Pressed again while it is being made (up to the engine's wait for its warmed invite), it makes no second
 * chat with an invite of its own and opens nothing more: it waits for that chat, opened once. Once the chat is made,
 * or not stored (said once for the whole app, `reportChatNotStored`), the next press makes a new one.
 */
export async function startNewChat(open: (sessionId: string) => void): Promise<void> {
  if (making) {
    await making.catch(() => {});
    return;
  }
  making = createPairedChat();
  let sessionId: string;
  try {
    sessionId = await making;
  } catch {
    return;
  } finally {
    making = null;
  }
  open(sessionId);
}
