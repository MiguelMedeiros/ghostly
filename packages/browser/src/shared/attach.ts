/**
 * Each chat's newest rows a page gets when it attaches (`EngineServer.attach`'s `newest`), not its whole history: a page
 * asks for the rest of a chat it shows whole (`HistoryRequest`, the open chat's `keepWhole`), and reads what lies further
 * back through the engine (saved messages, the cards' index, the chat list's search). Every host attaches its pages so:
 * the extension's port carries JSON (about 20 MiB for 50 chats of 2,000 messages, at each tab opened), and the Desktop's
 * store answers a whole history as JSON over IPC (9.9 MB for a chat of 20,000 messages, read at every start for each
 * chat, opened or not).
 */
export const ATTACH_NEWEST = 400;
