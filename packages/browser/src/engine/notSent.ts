/**
 * What a send hands back when the message did not leave this device: every relay refused it or was not asked, and it
 * was not out before (`PublishFailedError`). Nothing about it is unconfirmed: a message that had not gone before waits
 * again (`waiting`, so it can be cancelled), and the ones written after it wait behind it (`NotSent.REASON`).
 *
 * Its own module, which outbox.ts re-exports: the app's delivery marks compare against its reasons, and a page without
 * the engine (the extension's) takes this class, not the outbox.
 */
export class NotSent {
  /** What a message that waits again says, in its details. */
  static readonly REASON = "No relay took it, so it has not left this device. It is sent by itself once one does.";
  /** What a new message that waits behind such a one says (`waitsItsTurn`). */
  static readonly BEHIND = "Waits for the messages before it to go.";
  /**
   * `error`: what the send said, kept as it was for a message queued already. `reason`: what the message that waits
   * again says (the contact's windows had no room for it, `MESSAGE_PACED`, rather than no relay taking it).
   */
  constructor(readonly error: string, readonly reason = NotSent.REASON) {}
}
