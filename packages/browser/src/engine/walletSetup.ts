import { buildBreezKey } from "./paymentAdapters/breezKey";
import type { WalletNetwork } from "@ghostly/core";
import type { WalletOffer, WalletSetupRecord, WalletSetupView, WalletType } from "../shared/types";

/**
 * What every profile gets by itself on Mainnet, in this order: the wallets made in one click, with nothing to set up.
 * Payments over Lightning (Cashu), a dollar token (USDT), Spark when the build includes Breez access, and Ark through
 * Arkade and through Second (Bark). Bitcoin on-chain is not one of them: on Mainnet it needs a source of one's own.
 */
export const DEFAULT_WALLETS: readonly WalletType[] = ["cashu", "usdt", ...(buildBreezKey() ? ["spark" as const] : []), "arkade", "bark"];
/** The network the setup makes wallets on: real money, to receive right away. */
export const SETUP_NETWORK: WalletNetwork = "mainnet";
/**
 * The version of the list above. A profile set up under an older one, or never (a profile from before the setup), gets
 * what the list gained since, once. A record without `version` is version 1.
 */
export const WALLET_SETUP_VERSION = 2;
/** What each version added to the list: a profile set up under an older one gets these. */
const ADDED_IN: Readonly<Record<number, readonly WalletType[]>> = { 2: ["arkade", "bark"] };
/** Kinds an older list held that are no longer made by themselves: on-chain, never made on Mainnet here. */
const RETIRED: readonly WalletType[] = ["bitcoin"];

export interface WalletSetupHost {
  /** The record as stored (absent: never set up). */
  record(): WalletSetupRecord | undefined;
  save(record: WalletSetupRecord): Promise<void>;
  /** What New can make of this kind on Mainnet now (read afresh). */
  offer(type: WalletType): Promise<WalletOffer | undefined>;
  /** Makes it, with the network's defaults, as New's one click does (checked before it counts as made). */
  create(type: WalletType): Promise<void>;
  /** The view changed: the page hears of it. */
  changed(): void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The record a profile goes on with at version `current`, or undefined when it is there already: what it had left,
 * without retired kinds, and the kinds the list gained since its version. No record, or one at version 0 (a new
 * profile, or one from before the setup): every default kind. A kind the person removed (`removed`) is never added,
 * at this version or any later one; a kind it does not list is never added back, so one made or skipped stays so.
 * `current` and `addedIn` are this build's, except in a test of a later version.
 */
export function upgraded(record: WalletSetupRecord | undefined, current = WALLET_SETUP_VERSION, addedIn = ADDED_IN): WalletSetupRecord | undefined {
  const version = record ? record.version ?? 1 : 0;
  if (version >= current) return undefined;
  const removed = record?.removed ?? [];
  const added = version === 0 ? DEFAULT_WALLETS : Object.entries(addedIn).flatMap(([v, kinds]) => (Number(v) > version && Number(v) <= current ? kinds : []));
  const left = [...new Set([...(record?.left ?? []).filter((t) => !RETIRED.includes(t)), ...added.filter((t) => DEFAULT_WALLETS.includes(t))])].filter((t) => !removed.includes(t));
  const failed = Object.fromEntries(Object.entries(record?.failed ?? {}).filter(([t]) => left.includes(t as WalletType)));
  return { version: current, left, ...(removed.length ? { removed } : {}), ...(Object.keys(failed).length ? { failed } : {}) };
}

/**
 * The wallet setup: every profile gets its default Mainnet wallets in the background, each kind once. What is made is
 * never made again, and a kind the person removed on Mainnet is remembered (`removed`), so it stays removed at every
 * later start and version; a kind the profile already has is left as it is. A kind that could not be made (a server
 * down, no network) keeps its reason for the Wallet page and is tried
 * again quietly at the next start, or when the person asks. Creating a wallet moves no money.
 */
export class WalletSetup {
  private running: Promise<void> | null = null;
  /** The kind `work` is making now. In memory only: never in the stored record, so a restart cannot leave it set. */
  private making: WalletType | undefined;

  constructor(private readonly host: WalletSetupHost) {}

  /** What the Wallet page shows: absent when there is nothing to say (done, or waiting only on a kind not offered). */
  view(): WalletSetupView | undefined {
    const record = this.host.record();
    const failed = (record?.left ?? []).flatMap((type) => {
      const reason = record?.failed?.[type];
      return reason ? [{ type, network: SETUP_NETWORK, reason }] : [];
    });
    if (!this.running && !failed.length) return undefined;
    return { running: !!this.running, failed, ...(this.making ? { making: this.making } : {}) };
  }

  /**
   * At start. A profile with no record (new, or from before the setup), or one set up under an older list, is brought
   * to this version first, in one save, before anything is tried: a reload from there goes on with what is left and
   * never adds a kind again. Then what is left is made.
   */
  async begin(): Promise<void> {
    const next = upgraded(this.host.record());
    if (next) await this.host.save(next);
    await this.run();
  }

  /** Tries what is left (or only `only`), one after the other. A run under way is joined, not doubled. */
  run(only?: WalletType): Promise<void> {
    if (this.running) return this.running;
    this.running = this.work(only).finally(() => { this.running = null; this.host.changed(); });
    this.host.changed();
    return this.running;
  }

  /** A wallet of this kind was made on this network (by the setup or by the person): nothing left to make of it. */
  async made(type: WalletType, network: WalletNetwork): Promise<void> {
    if (network === SETUP_NETWORK) await this.drop(type);
  }

  /**
   * The person removed their wallet of this kind on this network. A default kind on Mainnet is remembered as removed,
   * kept across versions, so the setup never makes it again; a profile with no record gets one (at version 0: still
   * to be set up, without that kind).
   */
  async removed(type: WalletType, network: WalletNetwork): Promise<void> {
    if (network !== SETUP_NETWORK || !DEFAULT_WALLETS.includes(type)) return;
    const record: WalletSetupRecord = this.host.record() ?? { version: 0, left: [] };
    if (record.removed?.includes(type)) return;
    const { failed: before, ...rest } = record;
    const failed = { ...before };
    delete failed[type];
    await this.host.save({ ...rest, left: record.left.filter((t) => t !== type), removed: [...(record.removed ?? []), type], ...(Object.keys(failed).length ? { failed } : {}) });
    this.host.changed();
  }

  /** The person does not want this kind made for them: it is not tried again. */
  async dismiss(type: WalletType): Promise<void> {
    await this.drop(type);
    this.host.changed();
  }

  private async work(only?: WalletType): Promise<void> {
    for (const type of [...this.host.record()?.left ?? []]) {
      if (only && type !== only) continue;
      // Removed (or made) while this run went on: never made here.
      const now = this.host.record();
      if (!now?.left.includes(type) || now.removed?.includes(type)) continue;
      const offer = await this.host.offer(type);
      if (offer?.exists) { await this.drop(type); continue; }
      // Not made here yet, or it asks for something (a form, a key): it waits, and says nothing.
      if (!offer?.available || offer.needs) continue;
      // The page says "Creating…" on this kind's row alone, not on a row the run has passed.
      this.making = type;
      this.host.changed();
      try {
        await this.host.create(type);
        await this.drop(type);
      } catch (error) {
        const record = this.host.record();
        if (record?.left.includes(type)) await this.host.save({ ...record, failed: { ...record.failed, [type]: message(error) } });
      } finally {
        this.making = undefined;
      }
      this.host.changed();
    }
  }

  private async drop(type: WalletType): Promise<void> {
    const record = this.host.record();
    if (!record?.left.includes(type)) return;
    const { failed: before, ...rest } = record;
    const failed = { ...before };
    delete failed[type];
    await this.host.save({ ...rest, left: record.left.filter((t) => t !== type), ...(Object.keys(failed).length ? { failed } : {}) });
  }
}
