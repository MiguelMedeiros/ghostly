import { sparkAddressKind, sparkInvoiceDetails } from "@ghostly/core";
import type { WalletNetwork, WalletState } from "../lib/platform";
import { routeArkSend, routeBitcoinSend, routeSend } from "../lib/sendRoute";
import { CASHU_MINT_SOURCE, networkState, receivingFirst, type InstanceCard } from "./walletCardData";
import { walletTotals } from "./walletTotals";

/** One card that can pay what Send was given: its ready balance (sats) when known, and whether it covers the amount. */
export interface SendChoice {
  id: string;
  name: string;
  /** Sats ready to spend now, as the Bitcoin total's breakdown says; `undefined` when its balance is not known here. */
  ready?: number;
  /** Covers the amount: `undefined` while there is no amount, or the card's balance is not known. */
  enough?: boolean;
}

export interface SendPick {
  /** The amount the destination names (an invoice's, a link's): not asked for then. */
  named?: number;
  /** The cards that can pay it, the rail it asks for first, the default card first among its own rail's. */
  choices: SendChoice[];
  /** The card picked: the first holding enough, else the first that does not say it holds less, else the first. */
  picked?: string;
}

/**
 * Which of a network's cards pays what Send on the Bitcoin total was given (`text`: an invoice, an address, a link), for
 * `amount` sats when the destination names none. Each card is asked as its own Send would ask (`routeSend`,
 * `routeBitcoinSend`...): one that would refuse the text is not offered. A `bitcoin:` link pays by its address first, then
 * its Ark leg, then its Lightning leg, as the chat reads one. Nothing compares fees, and a payment is never split: one card pays.
 */
export function sendPick(state: WalletState, network: WalletNetwork, cards: InstanceCard[], text: string, amount?: number): SendPick {
  const given = text.trim();
  if (!given) return { choices: [] };
  const link = /^bitcoin:/i.test(given);
  const rows = new Map((walletTotals(state, network, cards).bitcoin?.rows ?? []).map((r) => [r.id, r]));
  let named: number | undefined;
  const found: { card: InstanceCard; rank: number }[] = [];
  for (const card of receivingFirst(cards.filter((c) => c.network === network))) {
    const row = rows.get(card.id);
    // A card at home on another device, or not set up, pays nothing here.
    if (!row || row.state === "away" || row.state === "none") continue;
    const s = networkState(state, network, card.card);
    const take = (rank: number, sats?: number | null) => { found.push({ card, rank }); if (named === undefined && typeof sats === "number" && sats > 0) named = sats; };
    switch (card.rail) {
      case "bitcoin": {
        const route = routeBitcoinSend(given, s.bitcoin?.network ?? "");
        if (route.kind === "address") take(0, route.amountSat);
        break;
      }
      case "arkade": case "bark": {
        const route = routeArkSend(given, card.rail, network);
        if (route.kind === "address") take(1, route.amountSat);
        break;
      }
      case "lightning": case "cashu": {
        const route = routeSend(given);
        const mints = card.rail === "cashu" || !s.lightning?.providerId || s.lightning.providerId === CASHU_MINT_SOURCE;
        if (card.rail === "lightning" && s.lightning?.capabilities?.send === false) break;
        // An invoice with no amount is paid only by the mints (WISP 203). The Cashu card after the Lightning ones: the
        // destination asks for Lightning.
        if (route.kind === "invoice" || route.kind === "destination" || (route.kind === "no-amount" && mints)) take(card.rail === "cashu" ? 3 : 2, route.kind === "invoice" ? route.invoice.amountSat : undefined);
        break;
      }
      case "spark": {
        const net = s.spark?.network ?? (network === "testnet" ? "regtest" : "bitcoin");
        const to = given === given.toUpperCase() ? given.toLowerCase() : given;
        const kind = link ? undefined : sparkAddressKind(to, net);
        const invoice = kind === "invoice" ? sparkInvoiceDetails(to, net) : undefined;
        if (kind && !invoice?.token) take(4, invoice?.amount);
        break;
      }
    }
  }
  const sats = named ?? (amount && amount > 0 ? amount : undefined);
  const choices = found.sort((a, b) => a.rank - b.rank).map(({ card }): SendChoice => {
    const row = rows.get(card.id);
    const ready = row && (row.state === "counted" || row.state === "shared") && row.amount !== undefined ? row.amount - (row.pending ?? 0) : undefined;
    return { id: card.id, name: card.name, ...(ready !== undefined ? { ready } : {}), ...(sats !== undefined && ready !== undefined ? { enough: ready >= sats } : {}) };
  });
  const picked = (choices.find((c) => c.enough === true) ?? choices.find((c) => c.enough !== false) ?? choices[0])?.id;
  return { ...(named !== undefined ? { named } : {}), choices, ...(picked ? { picked } : {}) };
}
