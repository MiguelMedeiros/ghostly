import type { ReceivedIdentityView } from "@ghostly/browser/shared/types";

/*
 * When a proof is in its last days, apart from the rest of `./identities`: the proof clock (components/identities/
 * proofClock.ts) times its redraws by it, and `./identities` draws the Identities dot from that clock.
 */

/**
 * When a proof counts as expiring soon: in its last week, or its last quarter when it was made for less
 * than a month (a 7-day proof is not "expiring" the day it is made).
 */
export const expiringSoon = (p: { issuedAt: number; expiresAt: number }, now = Date.now() / 1000) =>
  p.expiresAt > now && p.expiresAt - now < Math.min(7 * 86400, (p.expiresAt - p.issuedAt) / 4);

/** When `expiringSoon` starts to hold (just after this time, in seconds). */
export const expiringFrom = (p: { issuedAt: number; expiresAt: number }) => p.expiresAt - Math.min(7 * 86400, (p.expiresAt - p.issuedAt) / 4);

/**
 * A contact's proof's life, as on its owner's card: from when they made it, not from when this device checked it. A
 * proof shared in its last week (a new chat, or shared again after a stop) was checked just then, and counted from that
 * check its last days started only in its last quarter: "Verified" here while their own card said "Expires in 5 days".
 */
export const receivedWindow = (r: Pick<ReceivedIdentityView, "issuedAt" | "verifiedAt" | "expiresAt">) =>
  ({ issuedAt: r.issuedAt ?? r.verifiedAt, expiresAt: r.expiresAt });
