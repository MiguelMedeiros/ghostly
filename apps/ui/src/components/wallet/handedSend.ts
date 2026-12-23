import { useEffect, useRef, useState } from "react";
import type { Action } from "./ui";

/**
 * What Send on the Bitcoin total hands to the card it picked (`TotalSend`): the text it was given and the amount, for the
 * card's own Send to fill in, where it is reviewed and paid as one typed there (a Mainnet card asks its confirmation).
 * `at` tells one hand-off from the next with the same text.
 */
export interface HandedSend { text: string; amount?: number; at: number }

/**
 * A card's panel takes a hand-off once (`take`: open Send, fill it in). Returns whether the Send in view is a handed one:
 * its camera does not start by itself then (`SendScan`'s `scanOnOpen`), what to pay is already there. Choosing another
 * action ends it.
 */
export function useHandedSend(send: HandedSend | undefined, action: Action, take: (send: HandedSend) => void): boolean {
  const [handed, setHanded] = useState(false);
  const taken = useRef<number | null>(null);
  // Before the hand-off's effect: on the render it opens Send in, the action before it does not end it.
  useEffect(() => { if (action !== "send") setHanded(false); }, [action]);
  // After every render, with that render's `take` (a new function each time): `at` lets each hand-off in once.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!send || taken.current === send.at) return;
    taken.current = send.at;
    setHanded(true);
    take(send);
  });
  return handed;
}
