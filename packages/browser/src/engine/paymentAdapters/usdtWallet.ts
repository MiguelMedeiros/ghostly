import { generateMnemonic, validateMnemonic } from '@scure/bip39';
import { awayFrom, refuseAway } from "./away";
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { ETHEREUM_USDT, EVM_TEST_CHAINS, SEPOLIA_TEST_USDT, USDT_PUBLIC_RPC, type WalletNetwork } from '@ghostly/core';
import { ModeChanged, ModeGate, WrongNetworkError, networkLabel } from './modeGate';
import { usdtMode } from './walletModes';
import { walletKey } from './walletNetworks';
import { viewNews } from './viewNews';
import { AskBackoff } from '../askBackoff';
import { STORES, store, transact, wrap } from '../../shared/idb';
import type { UsdtAdapter, UsdtConfig } from './usdt';
import { intentRepository, sealSeed, unsealSeed } from './persistence';
import { openPasswordSeed, openRecordSecret, recordSealer, sealPasswordSeed, type RecordSecret } from '../dataKey';
import type { SavedIntent } from './coordinator';
import { ALWAYS_PACE, type WalletPace, type WalletTick } from './walletPace';

export interface UsdtWalletView {
  /** `read`: the balances were read once since this wallet opened (until then they say nothing). */
  configured:boolean; locked:boolean; read?:true; automatic?:boolean; network?:UsdtConfig['network']; provider?:string;
  chainId?:number; token?:string; decimals?:number; address?:string;
  balance:string; gasBalance:string; error?:string;
}
export interface UsdtCreate {network:UsdtConfig['network'];provider:string;token:string;password?:string;mnemonic?:string}
/** The Ethereum libraries, a large part of the app: loaded once a USDT wallet is made, opened or restored, not with the engine. */
const loadUsdt=()=>import('./usdt');
/** Every new profile starts with this wallet: an address to receive on, nothing to set up. */
export const DEFAULT_USDT = {network:'ethereum',provider:USDT_PUBLIC_RPC.ethereum,token:ETHEREUM_USDT} as const satisfies Omit<UsdtCreate,'password'|'mnemonic'>;
/** A Testnet USDT wallet starts on Sepolia, with Aave's test USDT (anyone can mint it from their faucet). */
export const TESTNET_USDT = {network:'sepolia',provider:USDT_PUBLIC_RPC.sepolia,token:SEPOLIA_TEST_USDT} as const satisfies Omit<UsdtCreate,'password'|'mnemonic'>;
export { usdtMode };
/**
 * A wallet with a device key opens by itself, and so does one sealed under the profile's data key (`automatic`, with
 * no device key); one sealed with a password (older profiles) waits for it and keeps it.
 */
interface SavedWallet {config:UsdtConfig;seed:RecordSecret;deviceKey?:string;automatic?:true}
const opensAlone=(saved?:SavedWallet)=>!!saved&&(!!saved.deviceKey||!!saved.automatic);
/** A seed is bound to its wallet's own key (`usdtWallet-mode-<network>`), and stays so once that wallet is retired. */
const SEED='usdt.seed';
const seedAt=(key:string)=>({store:STORES.settings,key,field:SEED});
/** The balance is read every 8 s while the RPC answers; a wallet that could not connect tries again after 30 s. */
const READ_MS=8000,CONNECT_MS=30000;
/**
 * An RPC that does not answer (down, rate-limiting, the device offline) is asked twice as late after each failure, up
 * to this (`AskBackoff`, as a Lightning card's source): at the fixed pace it was about 1,500 failed requests an hour
 * against the public RPC every new profile shares. An answer, and the app coming back (`wake`), go back to the pace.
 */
export const USDT_SLOW_MS=5*60_000;
/**
 * Off the Wallet page, with no USDT receipt of its network waiting, a balance read that answered is asked twice as late
 * each time, up to this: at 8 s it was about 11,000 reads a day per open app against the public RPC, for a balance
 * nobody looks at (a payment to this wallet shows in its chat, through its receipt). The page opening, or a receipt
 * frame coming, reads at once and goes back to 8 s.
 */
export const USDT_IDLE_MS=5*60_000;
/** The defaults a new wallet of this network is made with, in one click. */
export const usdtDefaults=(network:WalletNetwork)=>network==='testnet'?TESTNET_USDT:DEFAULT_USDT;
/** The USDT wallet of one network: Mainnet's and Testnet's are both open at once, each under its own key. */
export class UsdtWallet {
  private readonly key:string;
  private saved?:SavedWallet;
  private epoch = 0;
  private timer?:WalletTick;
  private retry?:WalletTick;
  /** What the waiting retry makes when it runs (`ready`'s `create`); undefined while none waits. */
  private retrying?:boolean;
  private readonly reads=new AskBackoff(READ_MS,USDT_SLOW_MS);
  private readonly connects=new AskBackoff(CONNECT_MS,USDT_SLOW_MS);
  private readonly idle=new AskBackoff(READ_MS,USDT_IDLE_MS);
  private readying?:Promise<void>;
  private stopped = false;
  private queue:Promise<unknown> = Promise.resolve();
  private gate=new ModeGate();
  adapter?:UsdtAdapter;
  view:UsdtWalletView={configured:false,locked:true,balance:'0',gasBalance:'0'};
  /** `changed(false)`: a balance read that found nothing new; the receipts are checked, the wallet view stays. */
  /** `pace`: when its own timers may ask the RPC (walletPace.ts). */
  /**
   * `watched`: the Wallet page is open, or a USDT receipt of this network waits for the chain (read after each balance
   * read): the wallet keeps its 8 s pace (USDT_IDLE_MS). A wallet made outside an engine (tests, tools) always does.
   */
  constructor(readonly network:WalletNetwork,private changed:(viewChanged?:boolean)=>void,private pace:WalletPace=ALWAYS_PACE,private watched:()=>boolean=()=>true) {this.key=walletKey('usdtWallet',network);}
  /** Creating, replacing and restoring never interleave: two of them could each think the profile is empty. */
  private serial<T>(run:()=>Promise<T>):Promise<T> {const next=this.queue.then(run,run);this.queue=next.catch(()=>{});return next;}
  async start() {this.saved=await wrap<SavedWallet|undefined>((await store(STORES.settings,'readonly')).get(this.key));this.view={...this.view,configured:!!this.saved,automatic:opensAlone(this.saved),...this.saved?.config,locked:true};}
  /**
   * Opens the wallet when it needs no password; `create`: makes the default one first when there is none. Retries
   * while the RPC is unreachable.
   */
  ensureReady(create=false):Promise<void> {
    // At home on another device (WISP 06 § Wallets that stay home): never opened here.
    if (awayFrom(`usdt:${this.network}`) !== undefined) return Promise.resolve();
    if(this.readying)return this.readying.then(()=>this.needsReady(create)?this.startReady(create):undefined);
    return this.startReady(create);
  }
  private startReady(create:boolean):Promise<void> {return this.readying??=this.ready(create).finally(()=>{this.readying=undefined;});}
  private needsReady(create:boolean) {return !this.stopped&&(this.saved?opensAlone(this.saved)&&!this.adapter:create);}
  private async ready(create:boolean) {
    this.pace.cancel(this.retry);this.retrying=undefined;
    try {
      if(!this.saved){if(create)await this.createDefault();}
      else if(opensAlone(this.saved) && !this.adapter)await this.serial(()=>this.stopped?Promise.resolve():this.unlock());
      this.connects.forget('rpc');
    } catch(error) {
      if(this.stopped||error instanceof ModeChanged)return;
      this.view={...this.view,error:`Connecting to Ethereum… ${error instanceof Error?error.message:''}`.trim()};this.changed();
      this.retrying=create;this.retry=this.pace.after(()=>void this.ensureReady(create),this.connects.missed('rpc',Date.now()));
    }
  }
  private createDefault() {return this.serial(async()=>{if(!this.saved)await this.createNow({...usdtDefaults(this.network)});});}
  /** A wallet of this network on its default chain and RPC, made now: it answers first, or nothing is saved. */
  createDefaultNow() {return this.serial(async()=>{if(this.saved)throw new Error(`There is already a ${networkLabel(this.network)} USDT wallet`);await this.createNow({...usdtDefaults(this.network)});});}
  get configured() {return !!this.saved;}
  /** A creation waiting on its RPC gives up now, saving nothing. */
  cutShort() {this.gate.interrupt();}
  resume() {this.gate.resume();}
  create(params:UsdtCreate) {return this.serial(()=>this.createNow(params));}
  private async createNow(params:UsdtCreate) {
    // At home on another device (WISP 06 § Wallets that stay home): never made again, unlocked or restored over here.
    refuseAway(`usdt:${this.network}`, "USDT");
    if(usdtMode(params.network)!==this.network)throw new WrongNetworkError(usdtMode(params.network),`${params.network==='ethereum'?'Ethereum':params.network} is a ${networkLabel(usdtMode(params.network))} network: this is the ${networkLabel(this.network)} USDT wallet`);
    const mnemonic=params.mnemonic?.trim() || generateMnemonic(wordlist);
    if(!validateMnemonic(mnemonic,wordlist))throw new Error('Invalid recovery phrase');
    // A seed sealed with a password the person chose keeps that password (WISP 04, Encrypted profile).
    const sealed=params.password?{seed:await sealPasswordSeed(await sealSeed(mnemonic,params.password),seedAt(this.key))}:await this.sealAlone(mnemonic);
    const {UsdtAdapter}=await loadUsdt();
    const config=await this.gate.within(UsdtAdapter.inspect({network:params.network,chainId:params.network==='ethereum'?1:EVM_TEST_CHAINS[params.network],provider:params.provider.replace(/\/$/,''),token:params.token}));
    const replaced=this.saved && await this.retirable('This USDT wallet already has funds or payments; it will not be replaced');
    const saved:SavedWallet={config,...sealed};
    const epoch=++this.epoch;
    let adapter:UsdtAdapter|undefined;
    try {adapter=await this.gate.within(UsdtAdapter.connect(config,mnemonic),a=>a.dispose());await this.save(saved,replaced||undefined);}
    catch(error){await adapter?.dispose();if(replaced)void this.ensureReady();throw error;}
    this.saved=saved;
    // The new chain at once: until its first balance is read (a slow RPC can take a minute), the card must not go on
    // showing the wallet it replaced, its chain or its address.
    this.view={configured:true,locked:true,automatic:opensAlone(saved),...config,balance:'0',gasBalance:'0'};
    if(epoch!==this.epoch){await adapter!.dispose();this.changed();return;}
    this.adapter=adapter;this.changed();await this.refresh();
  }
  async unlock(password?:string) {
    // At home on another device (WISP 06 § Wallets that stay home): never made again, unlocked or restored over here.
    refuseAway(`usdt:${this.network}`, "USDT");
    if(!this.saved)throw new Error('Create a USDT wallet first');
    if(this.adapter)return;
    if(!opensAlone(this.saved)&&!password)throw new Error('Enter the USDT wallet password');
    const epoch=++this.epoch;const mnemonic=await this.openSeed(this.saved,password);const {UsdtAdapter}=await loadUsdt();const adapter=await this.gate.within(UsdtAdapter.connect(this.saved.config,mnemonic),a=>a.dispose());
    if(epoch!==this.epoch){await adapter.dispose();return;}
    this.adapter=adapter;await this.refresh();
  }
  /** Shutting down: nothing reconnects afterwards. */
  async stop() {this.stopped=true;this.gate.close();await this.serial(()=>this.lock());}
  /** The person removes this wallet (see ArkWallet.remove): closed and its record, with its sealed seed, deleted. */
  remove():Promise<void> {
    this.gate.interrupt();
    return this.serial(async()=>{
      await this.lock();
      await transact([STORES.settings],s=>{s[STORES.settings].delete(this.key);});
      this.saved=undefined;
      this.view={configured:false,locked:true,balance:'0',gasBalance:'0'};this.changed();
    }).finally(()=>this.gate.resume());
  }
  async lock() {++this.epoch;this.pace.cancel(this.timer);this.pace.cancel(this.retry);this.retrying=undefined;this.reads.forget('rpc');this.connects.forget('rpc');this.idle.forget('rpc');const adapter=this.adapter;this.adapter=undefined;this.view={...this.view,locked:true};this.changed();await adapter?.dispose();}
  /** Stopping ends it where it is: a wallet shutting down needs no balance. */
  async refresh() {
    this.pace.cancel(this.timer);const adapter=this.adapter;if(!adapter)return;
    const before=this.view;let wait=READ_MS;
    try {
      const address=await this.gate.within(adapter.address()),balances=await this.gate.within(adapter.balances());if(adapter!==this.adapter)return;this.view={configured:true,locked:false,read:true,automatic:opensAlone(this.saved),...adapter.config,address,...balances};this.reads.forget('rpc');
      if(this.watched())this.idle.forget('rpc');else wait=this.idle.missed('rpc',Date.now());
    }
    catch(error) {if(error instanceof ModeChanged||adapter!==this.adapter)return;this.view={...this.view,error:'RPC unavailable. Balance may be stale.'};wait=this.reads.missed('rpc',Date.now());}
    // Every 8 s: a read that says what the view already did is no news for the wallet view (`changed(false)`).
    this.changed(viewNews(before,this.view));if(this.adapter){this.pace.cancel(this.timer);this.timer=this.pace.after(()=>void this.refresh(),wait);}
  }
  /**
   * The Wallet page opened, or a USDT receipt frame came: the balance (and the receipts after it) are read now, not at
   * the end of an idle wait, then every 8 s while it is `watched`.
   */
  hurry() {this.idle.forget('rpc');if(this.adapter&&!this.stopped&&this.pace.allowed())void this.refresh();}
  /**
   * The app is back (in front, online, the computer woke): a wallet whose last read or connect failed tries now, not
   * at the end of its wait. One that reads fine keeps its pace. Nothing while the wallets may not ask (walletPace.ts).
   */
  wake() {
    if(this.stopped||!this.pace.allowed())return;
    if(this.adapter){if(this.view.error){this.reads.forget('rpc');void this.refresh();}return;}
    if(this.retrying!==undefined&&!this.readying){const create=this.retrying;this.connects.forget('rpc');void this.ensureReady(create);}
  }
  /** Testnet on Sepolia: 1,000 TEST-USDT from Aave's faucet, paid with this wallet's own test ETH. */
  async getTestTokens():Promise<string> {const hash=await this.require().mintTestTokens();void this.refresh();return hash;}
  require() {if(!this.adapter)throw new Error('Unlock your USDT wallet or wait for it to connect');return this.adapter;}
  target() {return this.require().target();}
  async reveal(password?:string) {if(!this.saved)throw new Error('No USDT wallet');return this.openSeed(this.saved,password);}
  /** A seed that opens by itself: beside its device key, or under the profile's data key (version 2, `automatic`). */
  private async sealAlone(mnemonic:string):Promise<Omit<SavedWallet,'config'>> {
    const sealer=recordSealer({store:STORES.settings,key:this.key});
    const seed=await sealer.seal(mnemonic,SEED);
    return sealer.beside.deviceKey?{seed,deviceKey:sealer.beside.deviceKey}:{seed,automatic:true};
  }
  /** The phrase: by itself when the wallet opens alone, else with the password it was sealed with. */
  private async openSeed(saved:SavedWallet,password?:string) {return opensAlone(saved)?openRecordSecret(saved.seed,saved.deviceKey,seedAt(this.key)):unsealSeed(await openPasswordSeed(saved.seed,seedAt(this.key)),password??'');}
  /** The backup file is always sealed with a password the person chooses, even for a wallet that opens by itself. */
  async exportBackup(password:string) {
    if(!this.saved)throw new Error('No USDT wallet to back up');
    if(password.length<12)throw new Error('Use at least 12 characters for the backup password');
    const mnemonic=await this.reveal(password);
    const intents=(await intentRepository.list()).filter(i=>this.ours(i));
    const plaintext=JSON.stringify({format:'ghostly-usdt',version:1,config:this.saved.config,mnemonic,intents});
    return JSON.stringify({format:'ghostly-usdt-encrypted',version:1,vault:await sealSeed(plaintext,password)});
  }
  restoreBackup(text:string,password:string):Promise<void> {return this.serial(async()=>{ refuseAway(`usdt:${this.network}`, "USDT");
    if(text.length>16*1024*1024)throw new Error('Backup is too large');
    const envelope=JSON.parse(text);
    if(envelope.format!=='ghostly-usdt-encrypted'||envelope.version!==1)throw new Error('Unsupported USDT backup');
    const payload=JSON.parse(await unsealSeed(envelope.vault,password)) as {format:string;version:number;config:UsdtConfig;mnemonic:string;intents:SavedIntent[]};
    if(payload.format!=='ghostly-usdt'||payload.version!==1||!validateMnemonic(payload.mnemonic,wordlist)||!Array.isArray(payload.intents))throw new Error('Invalid USDT backup');
    if(usdtMode(payload.config.network)!==this.network)throw new WrongNetworkError(usdtMode(payload.config.network),`This backup is a ${networkLabel(usdtMode(payload.config.network))} USDT wallet`);
    const config=await (await loadUsdt()).UsdtAdapter.inspect(payload.config);
    if(config.codeHash!==payload.config.codeHash||config.decimals!==payload.config.decimals||payload.intents.some(i=>i.review.method!=='usdt'||i.review.chainId!==config.chainId||i.review.token?.toLowerCase()!==config.token.toLowerCase()))throw new Error('Backup token or network mismatch');
    const saved:SavedWallet={config,...await this.sealAlone(payload.mnemonic)};
    const replaced=this.saved && await this.retirable('Restore into a fresh profile or an unused wallet; this wallet will not be replaced');
    await this.save(saved,replaced||undefined,payload.intents.map(intent=>({...intent,review:{...intent.review,state:['pending','submitted','unknown'].includes(intent.review.state)?'unknown':intent.review.state}})));
    this.saved=saved;this.view={configured:true,locked:true,automatic:true,...config,balance:'0',gasBalance:'0'};this.changed();
  });}
  /**
   * The current wallet may make way for another network or a restore only while it has never paid or been paid
   * and holds neither tokens nor gas. It is archived, not deleted, so its seed survives a mistake.
   */
  private async retirable(refusal:string):Promise<SavedWallet> {
    const saved=this.saved!;
    if((await intentRepository.list()).some(i=>this.ours(i)))throw new Error(refusal);
    if(this.adapter){const {balance,gasBalance}=await this.gate.within(this.adapter.balances());if(BigInt(balance)>0n||BigInt(gasBalance)>0n)throw new Error(refusal);}
    await this.lock();
    return saved;
  }
  /** A payment of this wallet's network (the other network's wallet has its own). */
  private ours(intent:SavedIntent) {return intent.review.method==='usdt'&&usdtMode(intent.review.network as UsdtConfig['network'])===this.network;}
  private async save(saved:SavedWallet,retired?:SavedWallet,intents:SavedIntent[]=[]) {
    await transact([STORES.settings,STORES.intents],s=>{
      if(retired)s[STORES.settings].put(retired,`usdtWallet-retired-${Date.now()}`);
      s[STORES.settings].put(saved,this.key);
      for(const intent of intents)s[STORES.intents].add(intent);
    });
  }
}
