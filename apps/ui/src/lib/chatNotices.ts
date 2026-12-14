import { clearChatNotification, clearExtensionNotices } from "./notifications";
import { closeWakeNotices } from "./wakePush";

/**
 * A chat deleted, or a group left, declined or gone (`chat`: a session id, or `group:<id>`; `path`: its address): every
 * notification that opens it goes. The extension's (Chrome keeps them past the page), the Android and Linux apps' one
 * for the chat, and the installed web app's wake-up notices: each stayed in the system's list, and a tap on one opened
 * a chat that is not there. Apart from notifications.ts, which the engine's sync loads too: the wake-up side is the
 * page's alone.
 */
export function forgetChatNotices(chat: string, path: string): void {
  clearChatNotification(chat);
  void clearExtensionNotices(chat);
  closeWakeNotices(path);
}
