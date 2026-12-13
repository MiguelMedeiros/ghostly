import { utf8Encode } from "./bytes";

/**
 * What a send says, and the DHT sizes, that the apps read on their own: a mark or a count compares against them. They
 * live here, not in ghostlink.ts or dhtDelivery.ts (which re-export them), so a page without the engine (the
 * extension's, whose engine runs in its offscreen document) takes these few lines, not the protocol they import.
 */

export const DHT_PACKET_BUDGET = "Text and authentication exceed the DHT packet budget. Shorten the message.";
/**
 * About the longest ASCII text, and edit, the DHT packet carries once sealed and signed: within the 256 bytes, the
 * envelope's authentication (and an edit's element) takes the rest. The edge moves by a byte or two with the chat (the
 * envelope's sequence, the edit's number), so the apps and the CLI say "about"; the CLI's `dhtPacketBudget.test.ts`
 * sends both sizes on two paired daemons.
 */
export const DHT_TEXT_FITS = 248, DHT_EDIT_FITS = 214;
/**
 * The bytes a text takes in the DHT packet, as `bodyFits` measures it: its UTF-8 once JSON-escaped, so a new line, a
 * quote or a backslash costs two and a control character six. What `DHT_TEXT_FITS` and `DHT_EDIT_FITS` are counted on.
 */
export const dhtTextBytes = (text: string): number => utf8Encode(JSON.stringify(text.trim())).length - 2;
/** What `sendMessage` says of a text the contact's windows have no room for yet: it did not go (`MessagePace`). */
export const MESSAGE_PACED = "Your contact takes a limited number of texts at a time. It goes by itself once they can take more.";
