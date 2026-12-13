import { useCallback, useReducer } from "react";

/*
 * The message each chat's composer answers (its Reply bar), kept while the chat's page is away, as the edit open in it
 * is (lib/keptEdits.ts) and as its draft is: another chat opened meanwhile, the Share to… picker. Back on the chat, the
 * bar is there again over the draft typed for it, and what is sent answers it. Only in memory, as an edit is: a reload
 * ends the reply, and the draft (in storage) is the field's alone.
 *
 * A chat is the composer's draft id: a session id, or `group:<id>`. Two readings of it: the message chosen (Reply
 * pressed), and the one a message sent in that chat answers, as its page last read it there (the original found in
 * the chat's messages, the contact's edit and all). A send asks for its own chat's: the composer goes on sending what
 * was queued after its chat is left, and that answers the reply of the chat it was typed in, never the one chosen in
 * the chat open now.
 */
const chosen = new Map<string, unknown>();
const read = new Map<string, unknown>();

/** The message this chat's composer answers, as its page chose it; null when none is. */
export function keptReply<T>(chat: string): T | null {
  return (chosen.get(chat) as T | undefined) ?? null;
}

/** The message this chat's composer answers from now on; null: none (Cancel, sent, the original gone, the chat gone). */
export function keepReply<T>(chat: string, message: T | null): void {
  read.delete(chat);
  if (message) chosen.set(chat, message);
  else chosen.delete(chat);
}

/** The reply as this chat's page reads it now: the original as the chat has it, or null when it is gone from it. */
export function readReply<T>(chat: string, message: T | null): void {
  if (chosen.has(chat)) read.set(chat, message);
  else read.delete(chat);
}

/** What a message sent in this chat now answers: its reply as its page last read it, or as chosen; null when none. */
export function replyNow<T>(chat: string): T | null {
  return ((read.has(chat) ? read.get(chat) : chosen.get(chat)) as T | undefined) ?? null;
}

/**
 * Sent with the reply to `id`: the reply of that chat ends, unless another message was chosen there meanwhile. Said at
 * once, so what is queued next in the chat answers nothing. True when it ended.
 */
export function replySent(chat: string, id: string): boolean {
  const now = replyNow<{ id: string }>(chat), mine = keptReply<{ id: string }>(chat);
  if (now?.id !== id && mine?.id !== id) return false;
  keepReply(chat, null);
  return true;
}

/** A chat gone (deleted, its group left or forgotten here): its reply goes with its draft. */
export function forgetKeptReply(chat: string): void {
  keepReply(chat, null);
}

/** Every chat's (a test's start). */
export function forgetKeptReplies(): void {
  chosen.clear();
  read.clear();
}

/**
 * The page's reply, as `useState` would hold it but kept per chat across the page going and coming back. A page that
 * changes chats (GroupChat stays mounted from one group to the next) shows the new chat's reply, if it has one.
 * `sent`: a message went with the reply to `id` in `chat` (the chat it was sent in, maybe not the one shown now).
 */
export function useKeptReply<T>(chat: string): [T | null, (message: T | null) => void, (chat: string, id: string) => void] {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const set = useCallback((message: T | null) => { keepReply(chat, message); redraw(); }, [chat]);
  const sent = useCallback((sentIn: string, id: string) => { if (replySent(sentIn, id)) redraw(); }, []);
  return [keptReply<T>(chat), set, sent];
}
