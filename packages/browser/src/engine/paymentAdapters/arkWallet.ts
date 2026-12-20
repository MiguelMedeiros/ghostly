import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { awayFrom, refuseAway, requireTurn } from "./away";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { arkAddressPrefix, validatePaymentTarget, type PaymentTarget } from "@ghostly/core";
import { deleteDatabase, store, STORES, transact, wrap } from "../../shared/idb";
import type { ArkadeAdapter, ArkConfig } from "./arkade";
import { sealSeed, unsealSeed } from "./persistence";
import { openPasswordSeed, openRecordSecret, recordSealer, sealPasswordSeed, type RecordSecret } from "../dataKey";
import { snapshotArkDatabase,restoreArkDatabase,encodeBackup,decodeBackup,type ArkDatabaseSnapshot } from "./backup";
import type { SavedIntent } from "./coordinator";
import type { WalletNetwork } from "@ghostly/core";
import { ModeChanged, ModeGate, WrongNetworkError, networkLabel } from "./modeGate";
import { RETIRE_READ_MS, arkMode } from "./walletModes";
import { walletKey } from "./walletNetworks";
import { viewNews } from "./viewNews";
import { AskBackoff } from "../askBackoff";
import { ALWAYS_PACE, type WalletPace, type WalletTick } from "./walletPace";
/** `read`: the balances were read once since this wallet opened (until then `balance` says nothing). */
export interface ArkWalletView { configured:boolean; locked:boolean; read?:true; automatic?:boolean; network?:ArkConfig["network"]; provider?:string; address?:string; boardingAddress?:string; incoming?:number; balance:number; recoverable?:number; sweeping?:number; small?:number;
  /** When the first coin still spendable expires (ms), unless it is renewed first; absent with no coin or no expiry known (WISP 06 § Wallets that stay home). */
  expiresAt?:number; error?:string }
/**
 * A wallet with a device key opens by itself, and so does one sealed under the profile's data key (`automatic`, with
 * no device key); one sealed with a password (older profiles) waits for it and keeps it. `quiet`: a default wallet the
 * setup made that has held nothing and was never opened (see `ArkWallet.shown`).
 */
interface StoredArk {config:ArkConfig;seed:RecordSecret;deviceKey?:string;automatic?:true;quiet?:true}
const opensAlone=(saved?:StoredArk)=>!!saved&&(!!saved.deviceKey||!!saved.automatic);
/** A seed is bound to its wallet's own key (`arkWallet-mode-<network>`), and stays so once that wallet is retired. */
const SEED="ark.seed";
const seedAt=(key:string)=>({store:STORES.settings,key,field:SEED});
export interface ArkCreate {network:ArkConfig["network"];provider:string;explorer:string;password?:string;mnemonic?:string}
/**
 * The Ark SDK, a large part of the app: loaded as a saved Ark wallet opens at start (every profile's default one too),
 * or once one is made or restored, not with the engine.
 */
const loadArkade=()=>import("./arkade");
export { RETIRE_READ_MS, arkMode };
/** Every new profile starts with this wallet: nothing to set up before receiving. */
export const DEFAULT_ARK = {network:"bitcoin",provider:"https://arkade.computer",explorer:"https://mempool.space/api"} as const satisfies Omit<ArkCreate,"password"|"mnemonic">;
const checkProviders=(network:ArkConfig["network"],...urls:string[])=>{for(const provider of urls)validatePaymentTarget({method:"arkade",network,provider,asset:"BTC",unit:"sat",address:`${arkAddressPrefix(network)}configuration`,expiresAt:Date.now()+60000});};
/** A Testnet Ark wallet starts on Mutinynet: a public test network with its own Ark server. */
export const TESTNET_ARK = {network:"mutinynet",provider:"https://mutinynet.arkade.sh",explorer:"https://mutinynet.com/api"} as const satisfies Omit<ArkCreate,"password"|"mnemonic">;
/**
 * The wallet is read every 10 s while its server answers; one that could not connect tries again after 30 s. A quiet
 * one (`StoredArk.quiet`) is read once as it opens, then only while the Wallet page is open, when a coin arrives (the
 * SDK's watcher says so) or when a payment needs it.
 */
const READ_MS=10_000,CONNECT_MS=30_000;
/**
 * A server that does not answer (down, the device offline) is asked twice as late after each failed refresh or
 * connect, up to this (`AskBackoff`, as a USDT wallet's RPC): at the fixed pace it was 360 refreshes an hour, each
 * several failed requests. An answer, and the app coming back (`wake`), go back to the pace.
 */
export const ARK_SLOW_MS=5*60_000;
/** The defaults a new wallet of this network is made with, in one click. */
export const arkDefaults=(network:WalletNetwork)=>network==="testnet"?TESTNET_ARK:DEFAULT_ARK;
/**
 * The Ark wallet of one network: a profile has one for Mainnet and one for Testnet, both open at once, each
 * stored under its own key (see walletNetworks.ts).
 */
export class ArkWallet {
  private readonly key:string;
  private saved?:StoredArk;
  private timer?:WalletTick;
  private retry?:WalletTick;
  /** What the waiting retry makes when it runs (`ready`'s `create`); undefined while none waits. */
  private retrying?:boolean;
  private readonly reads=new AskBackoff(READ_MS,ARK_SLOW_MS);
  private readonly connects=new AskBackoff(CONNECT_MS,ARK_SLOW_MS);
  private readying?:Promise<void>;
  private stopped=false;
  private queue:Promise<unknown>=Promise.resolve();
  private gate=new ModeGate();
  /** The Wallet page is open (`shown`). */
  private pageOpen=false;
  /** Stops listening for coins arriving (a quiet wallet's, `hear`). */
  private stopHearing?:()=>void;
  adapter?:ArkadeAdapter;
  view:ArkWalletView={configured:false,locked:true,balance:0};
  /** `changed(false)`: a balance read that found nothing new; the receipts are checked, the wallet view stays. */
  /** `pace`: when its own timers may ask the server (walletPace.ts). */
  constructor(readonly network:WalletNetwork,private changed:(viewChanged?:boolean)=>void,private pace:WalletPace=ALWAYS_PACE) {this.key=walletKey("arkWallet",network);}
  /** Creating, replacing and restoring never interleave: two of them could each think the profile is empty. */
  private serial<T>(run:()=>Promise<T>):Promise<T>{const next=this.queue.then(run,run);this.queue=next.catch(()=>{});return next;}
  async start() {this.saved=await wrap<StoredArk|undefined>((await store(STORES.settings,"readonly")).get(this.key));this.view={configured:!!this.saved,locked:true,automatic:opensAlone(this.saved),balance:0,network:this.saved?.config.network,provider:this.saved?.config.provider};}
  /**
   * Opens the wallet when it needs no password; `create`: makes the default one first when there is none. Retries
   * while the provider is unreachable.
   */
  ensureReady(create=false):Promise<void> {
    // At home on another device (WISP 06 § Wallets that stay home): never opened here.
    if (awayFrom(`arkade:${this.network}`) !== undefined) return Promise.resolve();
    // One already under way may not have created: once it ends, look again (once).
    if(this.readying)return this.readying.then(()=>this.needsReady(create)?this.startReady(create):undefined);
    return this.startReady(create);
  }
  private startReady(create:boolean):Promise<void> {return this.readying??=this.ready(create).finally(()=>{this.readying=undefined;});}
  private needsReady(create:boolean) {return !this.stopped&&(this.saved?opensAlone(this.saved)&&!this.adapter:create);}
  private async ready(create:boolean) {
    this.pace.cancel(this.retry);this.retrying=undefined;
    try {
      await requireTurn();
      if(!this.saved){if(create)await this.createDefault();}
      else if(opensAlone(this.saved) && !this.adapter)await this.serial(()=>this.stopped?Promise.resolve():this.unlock());
      this.connects.forget("server");
    } catch(error) {
      if(this.stopped||error instanceof ModeChanged)return;
      this.view={...this.view,error:`Connecting to Ark… ${error instanceof Error?error.message:""}`.trim()};this.changed();
      this.retrying=create;this.retry=this.pace.after(()=>void this.ensureReady(create),this.connects.missed("server",Date.now()));
    }
  }
  private createDefault() {return this.serial(async()=>{if(!this.saved)await this.createNow({...arkDefaults(this.network)});});}
  /**
   * A wallet of this network with its default Ark server, made now: it answers first, or nothing is saved. `quiet`:
   * made by the setup, it is read on demand until it holds something or is opened (`StoredArk.quiet`).
   */
  createDefaultNow(quiet=false) {return this.serial(async()=>{if(this.saved)throw new Error(`There is already a ${networkLabel(this.network)} Ark wallet`);await this.createNow({...arkDefaults(this.network)},quiet);});}
  get configured() {return !!this.saved;}
  /** A creation waiting on its server gives up now, saving nothing. */
  cutShort() {this.gate.interrupt();}
  resume() {this.gate.resume();}
  create(params:ArkCreate) {return this.serial(()=>this.createNow(params));}
  private async createNow(params:ArkCreate,quiet=false) {
    // At home on another device (WISP 06 § Wallets that stay home): never made again, unlocked or restored over here.
    refuseAway(`arkade:${this.network}`, "Ark");
    const [{ARK_NETWORKS,ArkadeAdapter},{RestArkProvider}]=await Promise.all([loadArkade(),import("@arkade-os/sdk")]);
    if(!ARK_NETWORKS.includes(params.network))throw new Error("Unsupported Ark network");
    if(arkMode(params.network)!==this.network)throw new WrongNetworkError(arkMode(params.network),`${params.network==="bitcoin"?"Bitcoin":params.network} is a ${networkLabel(arkMode(params.network))} network: this is the ${networkLabel(this.network)} Ark wallet`);
    checkProviders(params.network,params.provider,params.explorer);
    const mnemonic=params.mnemonic?.trim() || generateMnemonic(wordlist);
    if(!validateMnemonic(mnemonic,wordlist))throw new Error("Invalid recovery phrase");
    // A seed sealed with a password the person chose keeps that password (WISP 04, Encrypted profile).
    const sealed=params.password?{seed:await sealPasswordSeed(await sealSeed(mnemonic,params.password),seedAt(this.key))}:await this.sealAlone(mnemonic);
    const info=await this.gate.within(new RestArkProvider(params.provider).getInfo());
    if(info.network!==params.network)throw new Error(`That Ark provider runs on ${info.network}, not ${params.network}`);
    const config:ArkConfig={network:params.network,provider:params.provider.replace(/\/$/,""),explorer:params.explorer.replace(/\/$/,""),serverKey:info.signerPubkey,walletId:crypto.randomUUID()};
    const replaced=this.saved && await this.retirable("This Ark wallet already has funds or payments; it will not be replaced");
    const saved:StoredArk={config,...sealed,...(quiet?{quiet}:{})};
    let adapter:ArkadeAdapter|undefined;
    try {adapter=await this.gate.within(ArkadeAdapter.connect(config,mnemonic),a=>a.dispose());await this.save(saved,replaced||undefined);}
    catch(error){await adapter?.dispose();if(replaced)void this.ensureReady();throw error;}
    this.saved=saved;this.adapter=adapter;this.hear(adapter);this.view={configured:true,locked:false,automatic:opensAlone(saved),balance:0,network:config.network,provider:config.provider};this.changed();
    // Made: its addresses and balance come in the background. A slow explorer must not hold up the creation.
    void this.refresh().catch(error=>console.warn("Ark refresh:",error instanceof Error?error.message:error));
  }
  async unlock(password?:string) {
    // At home on another device (WISP 06 § Wallets that stay home): never made again, unlocked or restored over here.
    refuseAway(`arkade:${this.network}`, "Ark");
    if(!this.saved)throw new Error("Create or restore an Ark wallet first");
    if(this.adapter)return;
    if(!opensAlone(this.saved)&&!password)throw new Error("Enter the Ark wallet password");
    const mnemonic=await this.openSeed(this.saved,password);
    const {ArkadeAdapter}=await loadArkade();
    this.adapter=await this.gate.within(ArkadeAdapter.connect(this.saved.config,mnemonic),a=>a.dispose());this.hear(this.adapter);await this.refresh();
  }
  /** A quiet wallet reads again when the SDK's own watcher hears a coin arrive: the read that follows sees it held. */
  private hear(adapter:ArkadeAdapter) {
    if(!this.saved?.quiet)return;
    void Promise.resolve().then(()=>adapter.onReceived(()=>{if(this.adapter===adapter)void this.refresh().catch(()=>{});}))
      .then(stop=>{if(this.adapter===adapter)this.stopHearing=stop;else stop();},()=>{});
  }
  /** A quiet wallet held something, was opened or made a payment target: from now on it keeps the usual pace. */
  private warm():Promise<void> {
    return this.serial(async()=>{
      const saved=this.saved;
      if(!saved?.quiet)return;
      const {quiet:_quiet,...rest}=saved;
      await transact([STORES.settings],s=>{s[STORES.settings].put(rest,this.key);});
      this.saved=rest;
    });
  }
  /**
   * The Wallet page opened (`open`) or closed, `chosen`: with this wallet's card the one shown. A quiet wallet is read
   * at the usual pace while the page is open, and no more once it closes; one whose card is shown is no longer quiet.
   */
  shown(open:boolean,chosen=false) {
    const was=this.pageOpen;this.pageOpen=open;
    if(chosen)void this.warm().catch(()=>{});
    if(!this.saved?.quiet)return;
    if(open&&!was)void this.refresh().catch(()=>{});
    else if(!open)this.pace.cancel(this.timer);
  }
  /** Shutting down: nothing reconnects afterwards. */
  async stop() {this.stopped=true;this.gate.close();await this.serial(()=>this.lock());}
  /**
   * The person removes this wallet (the engine checked what it holds and what they confirmed): an opening under way
   * gives up, the wallet closes, and its record and its SDK database are deleted. Another can be made afterwards;
   * retired wallets, under their own keys, stay as they were.
   */
  remove():Promise<void> {
    this.gate.interrupt();
    return this.serial(async()=>{
      const saved=this.saved;
      await this.lock();
      await transact([STORES.settings],s=>{s[STORES.settings].delete(this.key);});
      this.saved=undefined;
      if(saved)await deleteDatabase(`ghostly-ark-${saved.config.walletId}`);
      this.view={configured:false,locked:true,balance:0};this.changed();
    }).finally(()=>this.gate.resume());
  }
  async lock() {this.pace.cancel(this.timer);this.pace.cancel(this.retry);this.stopHearing?.();this.stopHearing=undefined;this.retrying=undefined;this.reads.forget("server");const adapter=this.adapter;this.adapter=undefined;this.view={...this.view,locked:true,address:undefined};this.changed();await adapter?.dispose();}
  async backup(password?:string) {if(!this.saved)throw new Error("No Ark wallet to back up");return {mnemonic:await this.openSeed(this.saved,password),config:this.saved.config};}
  /** A seed that opens by itself: beside its device key, or under the profile's data key (version 2, `automatic`). */
  private async sealAlone(mnemonic:string):Promise<Omit<StoredArk,"config">> {
    const sealer=recordSealer({store:STORES.settings,key:this.key});
    const seed=await sealer.seal(mnemonic,SEED);
    return sealer.beside.deviceKey?{seed,deviceKey:sealer.beside.deviceKey}:{seed,automatic:true};
  }
  /** The phrase: by itself when the wallet opens alone, else with the password it was sealed with. */
  private async openSeed(saved:StoredArk,password?:string) {return opensAlone(saved)?openRecordSecret(saved.seed,saved.deviceKey,seedAt(this.key)):unsealSeed(await openPasswordSeed(saved.seed,seedAt(this.key)),password??"");}
  /** The backup file is always sealed with a password the person chooses, even for a wallet that opens by itself. */
  async exportBackup(password:string):Promise<string> {
    if(password.length<12)throw new Error("Use at least 12 characters for the backup password");
    const {mnemonic,config}=await this.backup(password);
    const database=await snapshotArkDatabase(config.walletId);
    const intents=(await wrap<SavedIntent[]>((await store(STORES.intents,"readonly")).getAll())).filter(i=>this.ours(i));
    const payload=encodeBackup({format:"ghostly-ark",version:1,sdk:"0.4.74",createdAt:Date.now(),mnemonic,config,database,intents});
    return JSON.stringify({format:"ghostly-ark-encrypted",version:1,vault:await sealSeed(payload,password)});
  }
  restoreBackup(text:string,password:string):Promise<void> {return this.serial(async()=>{ refuseAway(`arkade:${this.network}`, "Ark");
    if(text.length>16*1024*1024)throw new Error("Ark backup is too large");
    const envelope=JSON.parse(text);
    if(envelope.format!=="ghostly-ark-encrypted" || envelope.version!==1)throw new Error("Unsupported Ark backup");
    const payload=decodeBackup(await unsealSeed(envelope.vault,password)) as {format:string;version:number;sdk:string;mnemonic:string;config:ArkConfig;database:ArkDatabaseSnapshot;intents:SavedIntent[]};
    if(payload.format!=="ghostly-ark" || payload.version!==1 || payload.sdk!=="0.4.74" || !validateMnemonic(payload.mnemonic,wordlist) || !Array.isArray(payload.intents))throw new Error("Invalid Ark backup payload");
    const config={...payload.config,walletId:crypto.randomUUID()};
    const {ARK_NETWORKS}=await loadArkade();
    if(!ARK_NETWORKS.includes(config.network))throw new Error("Unsupported Ark network in backup");
    if(arkMode(config.network)!==this.network)throw new WrongNetworkError(arkMode(config.network),`This backup is a ${networkLabel(arkMode(config.network))} Ark wallet`);
    checkProviders(config.network,config.provider,config.explorer);
    if(payload.intents.some(i=>i.review.method!=="arkade" || i.review.provider!==config.provider || i.review.network!==config.network))throw new Error("Backup intents do not match its wallet");
    const saved:StoredArk={config,...await this.sealAlone(payload.mnemonic)};
    const replaced=this.saved && await this.retirable("Restore into a fresh profile or an unused wallet; this wallet will not be replaced");
    await restoreArkDatabase(config.walletId,payload.database);
    await this.save(saved,replaced||undefined,payload.intents.map(intent=>{
      // An older backup cannot prove an apparently pending attempt was never submitted.
      const state=["pending","submitted","unknown"].includes(intent.review.state)?"unknown":intent.review.state;
      return {...intent,review:{...intent.review,state}};
    }));
    this.saved=saved;
    this.view={configured:true,locked:true,automatic:true,balance:0,network:config.network,provider:config.provider};this.changed();
  });}
  /** Stopping ends it where it is: a wallet shutting down needs no balance. */
  async refresh() {await this.poll().catch(error=>{if(!(error instanceof ModeChanged))throw error;});}
  private async poll() {
    this.pace.cancel(this.timer);
    const adapter=this.adapter;
    if(!adapter)return;
    // Each part on its own: an address to receive on is useful even while the balance cannot be read.
    const failed:string[]=[];
    const read=async<T>(what:string,work:()=>Promise<T>,previous:T):Promise<T>=>{try{return await this.gate.within(work());}catch(error){if(error instanceof ModeChanged)throw error;failed.push(what);console.warn(`Ark ${what}:`,error instanceof Error?error.message:error);return previous;}};
    const address=await read("address",()=>adapter.address(),this.view.address);
    // Both addresses are this wallet's own; the rest asks an explorer, which can take a while.
    const boardingAddress=await read("boarding address",()=>adapter.boardingAddress(),this.view.boardingAddress);
    if(this.adapter!==adapter)return;
    if(address!==this.view.address||boardingAddress!==this.view.boardingAddress){this.view={...this.view,configured:true,locked:false,address,boardingAddress};this.changed();}
    const {balance,incoming}=await read("balance",()=>adapter.balances(),{balance:this.view.balance,incoming:this.view.incoming});
    const {recoverable,sweeping,small}=await read("recoverable",()=>adapter.expired(),{recoverable:this.view.recoverable,sweeping:this.view.sweeping,small:this.view.small});
    // The expiry is for the move between devices only: one not read leaves the last one, and no error on the card.
    const expiresAt=await this.gate.within(Promise.resolve().then(()=>adapter.expiresAt?.())).catch((error)=>{if(error instanceof ModeChanged)throw error;return this.view.expiresAt;});
    if(this.adapter!==adapter)return;
    const balancesRead=this.view.read||!failed.some((what)=>what==="balance"||what==="recoverable");
    const before=this.view;
    this.view={configured:true,locked:false,...(balancesRead?{read:true as const}:{}),automatic:opensAlone(this.saved),network:adapter.config.network,provider:adapter.config.provider,address,boardingAddress,incoming,balance,recoverable,sweeping,small,...(expiresAt!==undefined?{expiresAt}:{}),
      error:failed.length?`Could not read the ${failed.join(", ")} from the Ark provider. Last values may be stale.`:undefined};
    // Every 10 s: a read that says what the view already did is no news for the wallet view (`changed(false)`).
    this.changed(viewNews(before,this.view));
    const wait=failed.length?this.reads.missed("server",Date.now()):READ_MS;
    if(!failed.length)this.reads.forget("server");
    // A quiet wallet that holds something now is no longer quiet; one still quiet waits to be asked again.
    const held=balance+(incoming??0)+(recoverable??0)+(sweeping??0)+(small??0)>0;
    if(held)void this.warm().catch(()=>{});
    if(this.saved?.quiet&&!held&&!this.pageOpen)return;
    if(this.adapter){this.pace.cancel(this.timer);this.timer=this.pace.after(()=>void this.refresh(),wait);}
  }
  /**
   * The app is back (in front, online, the computer woke): a wallet whose last refresh or connect failed tries now,
   * not at the end of its wait. One that reads fine keeps its pace. Nothing while the wallets may not ask (walletPace.ts).
   */
  wake() {
    if(this.stopped||!this.pace.allowed())return;
    if(this.adapter){if(this.view.error){this.reads.forget("server");void this.refresh();}return;}
    if(this.retrying!==undefined&&!this.readying){const create=this.retrying;this.connects.forget("server");void this.ensureReady(create);}
  }
  /** Swept outputs back into the balance (refused while expired ones wait for the sweep); the next refresh shows them. */
  async recover():Promise<string> {const txid=await this.require().recover();await this.refresh();return txid;}
  /** A payment to this wallet will come: a quiet one is quiet no more, and goes back to the usual pace. */
  async target():Promise<PaymentTarget> {const adapter=this.require();if(this.saved?.quiet){await this.warm().catch(()=>{});void this.refresh().catch(()=>{});}return {method:"arkade",network:adapter.config.network,provider:adapter.config.provider,asset:"BTC",unit:"sat",address:await adapter.requestAddress(),expiresAt:Date.now()+15*60*1000};}
  require() {if(!this.adapter)throw new Error("Unlock your Ark wallet or wait for it to connect");return this.adapter;}
  /**
   * The current wallet may make way for another network or a restore only while it has never paid or been paid
   * and holds nothing. It is archived, not deleted, so its seed survives a mistake.
   */
  private async retirable(refusal:string):Promise<StoredArk> {
    const saved=this.saved!;
    const intents=await wrap<SavedIntent[]>((await store(STORES.intents,"readonly")).getAll());
    if(intents.some(i=>this.ours(i)))throw new Error(refusal);
    if(this.adapter && await this.gate.within(this.held(this.adapter))>0)throw new Error(refusal);
    await this.lock();
    return saved;
  }
  /**
   * What the wallet holds, asked of its server. A test network's server that stopped answering must not hold the
   * wallet on it (one that never answered does not either): past RETIRE_READ_MS the last balance read stands.
   * Mainnet waits for its server's own word.
   */
  private held(adapter:ArkadeAdapter):Promise<number> {
    const asked=adapter.balance();
    if(this.network!=="testnet")return asked;
    return new Promise<number>((resolve,reject)=>{
      const timer=setTimeout(()=>resolve(this.view.balance),RETIRE_READ_MS);
      asked.then(resolve,reject).finally(()=>clearTimeout(timer));
    });
  }
  /** A payment of this wallet's network (the other network's wallet has its own). */
  private ours(intent:SavedIntent) {return intent.review.method==="arkade"&&arkMode(intent.review.network as ArkConfig["network"])===this.network;}
  private async save(saved:StoredArk,retired?:StoredArk,intents:SavedIntent[]=[]) {
    await transact([STORES.settings,STORES.intents],stores=>{
      if(retired)stores[STORES.settings].put(retired,`arkWallet-retired-${Date.now()}`);
      stores[STORES.settings].put(saved,this.key);
      for(const intent of intents)stores[STORES.intents].add(intent);
    });
  }
}
