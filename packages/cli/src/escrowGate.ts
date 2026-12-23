import type { Settings } from "@ghostly/browser/shared/types";
import { CliError } from "./errors";

/**
 * The escrow owner gate (WISP 406) is two settings: `escrowAutoApproveSats`, the amount an escrow action may move
 * without the owner's approval, and `escrowOwnerChat`, the chat where the owner approves. Over the CLI and its socket
 * they changed with nothing asked, so whoever reached the socket could raise the amount or clear the chat, and every
 * later fund, release, refund, sweep or ruling went through on `--confirm` alone. Loosening the gate now takes
 * `confirm: true` (`--confirm`), and `confirmReal: true` (`--confirm-real`) too while Mainnet (Beta) escrow is on (or
 * the same call turns it on), as every Mainnet spend of the CLI does. Tightening it asks nothing: a lower amount, an
 * owner chat set where none was, or the value already stored.
 *
 * Kept to the CLI and its socket: the apps have no control for either setting, and their Settings call the engine
 * directly (`updateSettings`), so nothing of theirs changes.
 */
export function checkEscrowGateChange(current: Settings, patch: Record<string, unknown>, confirm: boolean, confirmReal: boolean): void {
  const loosened: string[] = [];
  const words: string[] = [];
  const amount = patch.escrowAutoApproveSats;
  const before = current.escrowAutoApproveSats ?? 0;
  if (typeof amount === "number" && amount > before) {
    loosened.push("escrowAutoApproveSats");
    words.push(`raising escrowAutoApproveSats from ${before} to ${amount} sats lets bigger escrow actions go through without the owner's approval`);
  }
  const chat = patch.escrowOwnerChat;
  const owner = current.escrowOwnerChat?.trim() ?? "";
  if (typeof chat === "string" && owner && chat.trim() !== owner) {
    loosened.push("escrowOwnerChat");
    words.push(chat.trim()
      ? "changing escrowOwnerChat moves the owner's approval to another chat"
      : "clearing escrowOwnerChat lets --confirm stand in for the owner's approval");
  }
  if (!loosened.length) return;
  const mainnet = current.escrowMainnetBeta === true || patch.escrowMainnetBeta === true;
  const what = words.join(", and ");
  const details = { settings: loosened, mainnet };
  if (!confirm) {
    throw new CliError("confirm", mainnet
      ? `Mainnet (Beta) escrow is on: ${what}, with real bitcoin at stake. Only the profile's owner does that: pass --confirm --confirm-real (confirm: true and confirmReal: true over the socket) to go on`
      : `${what[0].toUpperCase()}${what.slice(1)}. Only the profile's owner does that: pass --confirm (confirm: true over the socket) to go on`, details);
  }
  if (mainnet && !confirmReal) {
    throw new CliError("confirm", `Mainnet (Beta) escrow is on: ${what}, with real bitcoin at stake. Pass --confirm-real (confirmReal: true over the socket) with --confirm to go on`, details);
  }
}
