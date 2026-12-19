/**
 * When the Ark, Bark, Spark and USDT wallets' own timers (the balance read every 8-10 s, the connect tried again) may
 * ask their servers. With Ghostly's network switch off, or the window hidden (`NodeOptions.pageHidden`), a timer that
 * comes due asks nothing: it waits, once per timer, for the app to be back (`catchUp`, from the engine's `wake` and
 * the switch turned on), which runs it then. A read under way when the window goes away ends as usual; what the person
 * asks for (send, receive, a refresh) never waits here.
 */
export interface WalletTick { run: () => void; timer?: ReturnType<typeof setTimeout> }

export class WalletPace {
  /** The timers that came due while the wallets could not ask: one per wallet timer, however long it waited. */
  private readonly owed = new Set<WalletTick>();

  /** `allowed`: whether the wallets may ask their servers now. */
  constructor(readonly allowed: () => boolean = () => true) {}

  /** `run` after `ms`, or, while the wallets may not ask then, at the next `catchUp`. */
  after(run: () => void, ms: number): WalletTick {
    const tick: WalletTick = { run };
    tick.timer = setTimeout(() => {
      tick.timer = undefined;
      if (this.allowed()) run();
      else this.owed.add(tick);
    }, ms);
    return tick;
  }

  /** The timer is not wanted any more (a read started anyway, the wallet closed or was removed). */
  cancel(tick: WalletTick | undefined): void {
    if (!tick) return;
    clearTimeout(tick.timer);
    tick.timer = undefined;
    this.owed.delete(tick);
  }

  /** The app is back, or the switch on: each timer that came due meanwhile runs now, once. */
  catchUp(): void {
    if (!this.allowed()) return;
    const due = [...this.owed];
    this.owed.clear();
    for (const tick of due) tick.run();
  }
}

/** A wallet made outside an engine (tests, tools): its timers always ask. */
export const ALWAYS_PACE = new WalletPace();

/** Whether this page is hidden: for the engine that runs in the page it shows (the web and desktop apps). */
export const pageHiddenNow = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";
