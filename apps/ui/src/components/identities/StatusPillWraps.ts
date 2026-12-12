import { createContext } from "react";

/**
 * Set inside a chat's card: a StatusPill wraps there. The card is about 230 px wide on a 320 px phone, and a long state
 * ("Não comprovado nas suas conversas", or "Proved by ~" with a long contact name) ran past the card and the bubble.
 * Wrapped, the pill breaks anywhere as the card's other lines do, and its corners are the card's (rounded-lg): a fully
 * rounded end on two lines would cut into the words. Elsewhere (the Identities page) a pill stays on one line.
 */
export const StatusPillWraps = createContext(false);
