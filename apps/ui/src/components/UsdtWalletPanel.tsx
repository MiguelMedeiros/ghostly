import {useState} from 'react';
import {ETHEREUM_USDT,SEPOLIA_TEST_USDT,formatPaymentAmount,parsePaymentAmount,type PaymentReview as Review} from '@ghostly/core';
import type {WalletPlatform,WalletState} from '../lib/platform';
import {PaymentReview} from './PaymentReview';
import {paymentStateLabel} from './paymentWords';
import {BackupRows} from './wallet/BackupRows';
import {Actions,Address,Amount,Block,Button,Notice,Row,Section,Segmented,input,type Action} from './wallet/ui';
import {useRun} from './wallet/run';
import {SendScan} from './wallet/SendScan';
import {typedByKey} from '../lib/typedByKey';
import {routeUsdtSend} from '../lib/sendRoute';
import {ButtonGroup,InputGroup,Truncate} from './layout';
import {useI18n} from '../contexts/I18nContext';
import { formatTokenAmount } from "../lib/amount";
import { useAmountText } from "../hooks/useAmountText";
import { problemText } from "../lib/problemText";
import { exactText } from "../lib/exactText";

type Network='ethereum'|'sepolia'|'evm-local';
const RPC:Record<Network,string>={ethereum:'https://ethereum.publicnode.com',sepolia:'https://ethereum-sepolia-rpc.publicnode.com','evm-local':'http://127.0.0.1:47070'};
const TOKEN:Record<Network,string>={ethereum:ETHEREUM_USDT,sepolia:SEPOLIA_TEST_USDT,'evm-local':''};
/** Where a network's USDT lives, for the chains with a name (a local chain is "this local chain", in words). */
const PLACE:Record<Exclude<Network,'evm-local'>,string>={ethereum:'Ethereum',sepolia:'Sepolia'};
export function UsdtWalletPanel({wallet,state,backupNow=false}:{wallet:WalletPlatform;state:WalletState;backupNow?:boolean}) {
 const usdt=state.usdt;
 const {t}=useI18n();
 // The button pressed is busy while it works and keeps the keys (`loading`, by the key `run` was given); the others wait.
 const {busy,running,error,run}=useRun();
 const [action,setAction]=useState<Action>('receive');
 const [recipient,setRecipient]=useState(''),[amount,setAmount]=useState(''),[gas,setGas]=useState('0.001'),[review,setReview]=useState<Review|null>(null);
 /** The gas ceiling in ETH ("0.001"), typed the person's way. */
 const gasField=useAmountText(gas,setGas,t.language??'en',18,t);
 /** Something was scanned, pasted or read from a picture that could not fill the form. */
 const [notUsable,setNotUsable]=useState(false);
 // A link or an address fills the form, where it is shown and reviewed as a typed one is. The amount goes with it: one
 // left from the last address is not meant for this one. A link typed by hand that fills nothing stays to be put right (`kept`).
 const given=(text:string,kept=false)=>{
  const route=routeUsdtSend(text,{chainId:usdt?.chainId,token:usdt?.token});
  setNotUsable(route.kind!=='address');
  if(kept&&route.kind!=='address')return;
  setRecipient(route.kind==='address'?route.address:'');
  setAmount(route.kind==='address'&&route.amount!==undefined?formatPaymentAmount(String(route.amount),usdt!.decimals!):'');
 };
 const [password,setPassword]=useState('');
 /** A network being set up that needs more than a click: a local chain has no well-known token. */
 const [pending,setPending]=useState<Network|null>(null),[provider,setProvider]=useState(''),[token,setToken]=useState('');
 const label=usdt?.chainId&&usdt.chainId!==1?'TEST-USDT':'USDT';
 const network:Network=usdt?.network??'ethereum';
 const ready=!!usdt?.configured&&!usdt.locked;
 const intents=(state.intents??[]).filter(i=>i.method==='usdt');
 const stuck=!!usdt?.configured&&!!usdt.automatic&&!ready;
 const canReplace=intents.length===0&&(stuck||(ready&&BigInt(usdt.balance)===0n&&BigInt(usdt.gasBalance)===0n));
 const funded=ready&&BigInt(usdt.balance)>0n;
 const use=(next:Network,params:{provider?:string;token?:string;mnemonic?:string}={})=>wallet.usdtCreate({network:next,provider:params.provider??RPC[next],token:params.token??TOKEN[next],mnemonic:params.mnemonic});
 /** Back to the network in use only closes the form; a network that needs a token contract asks for it first. */
 const choose=(next:Network)=>{setPending(null);if(next===network)return;if(next==='ethereum')void run(()=>use('ethereum'));else{setPending(next);setProvider(RPC[next]);setToken(TOKEN[next]);}};

 return <div className="space-y-6" data-testid="usdt-wallet" aria-label={t('wallet.usdt.wallet')}>
  {!usdt?.configured||(usdt.locked&&usdt.automatic)?<div className="bg-surface rounded-xl p-6 text-center space-y-2" data-testid="usdt-connecting"><p className="text-text-primary">{t('wallet.panel.connecting',{wallet:'USDT'})}</p>{usdt?.error ? <Notice problem={problemText(usdt.error, t)} tone="muted" /> : <Notice>{t('wallet.panel.firstTime')}</Notice>}</div>
  :!ready?<Section title={t('wallet.panel.unlock.title')}><Row label={t('wallet.panel.unlock.withPassword')}/><Block><InputGroup><input aria-label={t('wallet.panel.unlock.password',{wallet:'USDT'})} type="password" autoComplete="current-password" className={input} value={password} onChange={e=>setPassword(e.target.value)}/><Button variant="primary" disabled={busy} loading={running==='unlock'} onClick={()=>void run(async()=>{await wallet.usdtUnlock(password);setPassword('');},'unlock')}>{t('wallet.panel.unlock.button',{wallet:'USDT'})}</Button></InputGroup></Block></Section>
  :<div className="space-y-4">
   <div>
    <p className="text-text-primary break-words" data-testid="usdt-balance"><span className="text-4xl font-semibold tabular-nums">{formatTokenAmount(usdt.balance,usdt.decimals,t.language)}</span> <span className="text-text-muted text-sm">{label}</span></p>
    <p className="mt-1 text-xs text-text-muted" data-testid="usdt-gas">{t('wallet.usdt.gas',{amount:formatTokenAmount(usdt.gasBalance,18,t.language)})}</p>
    {usdt.chainId!==1&&<p className="mt-1 text-xs text-warn-ink">{network==='sepolia'?t('wallet.usdt.sepoliaTest'):t('wallet.usdt.localTest')}</p>}
   </div>
   <Actions value={action} onChange={setAction}/>
   {action==='receive'&&<div className="bg-surface rounded-xl p-4 animate-fade-in"><Address value={usdt.address} qr={usdt.address ? `ethereum:${usdt.address}@${usdt.chainId}` : undefined} testId="usdt-address" note={network==='evm-local'?t('wallet.usdt.receiveNoteLocal',{token:label}):t('wallet.usdt.receiveNote',{token:label,place:PLACE[network]})}/></div>}
   {action==='send'&&<div className="bg-surface rounded-xl p-4 space-y-3 animate-fade-in">
    <SendScan onText={given} disabled={busy} scanOnOpen>
    <input aria-label={t('wallet.panel.recipient',{wallet:'USDT'})} placeholder={t('wallet.usdt.recipientPlaceholder')} {...exactText} className={`${input} font-mono text-xs`} value={recipient} onChange={e=>{const text=e.target.value.trim();if(/^ethereum:/i.test(text)&&!typedByKey(e))given(text);else{setNotUsable(false);setRecipient(text);}}} onBlur={()=>{if(/^ethereum:/i.test(recipient))given(recipient,true);}}/>
    {notUsable&&<Notice tone="error" testId="wallet-send-unknown">{t('wallet.panel.notAddress',{wallet:'USDT'})}</Notice>}
    <Amount value={amount} onChange={setAmount} unit={label} decimals={usdt.decimals}/>
    <label className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-sm text-text-secondary">{t('wallet.usdt.feeLimit')}<span className="flex items-center gap-2"><input aria-label={t('wallet.usdt.gasInput')} inputMode="decimal" className={`${input} w-28 text-end`} aria-invalid={gasField.hint?true:undefined} value={gasField.text} onChange={e=>gasField.change(e.target.value)}/>ETH</span></label>
    {gasField.hint&&<Notice tone="error" testId="usdt-gas-unclear">{gasField.hint}</Notice>}
    <Button variant="primary" className="w-full" loading={running==='review'} disabled={busy||!!review||!funded||!recipient||/^ethereum:/i.test(recipient)||!Number(amount)||!gas} onClick={()=>void run(async()=>{const now=Date.now();setReview(await wallet.preparePayment({target:{method:'usdt',network:usdt.network!,provider:usdt.provider!,asset:usdt.chainId===1?'USDT':'TEST-USDT',unit:'token-base',address:recipient,token:usdt.token,decimals:usdt.decimals,chainId:usdt.chainId,issuedAt:now,expiresAt:now+15*60*1000},amount:parsePaymentAmount(amount,usdt.decimals!),feeCap:parsePaymentAmount(gas,18),payee:recipient}));},'review')}>{funded?t('wallet.panel.review'):t('wallet.panel.noBalance')}</Button>
    <Notice>{BigInt(usdt.gasBalance)===0n?t('wallet.usdt.needsGas'):t('wallet.usdt.approve')}</Notice>
    </SendScan>
   </div>}
   {review&&<PaymentReview key={review.id} review={review} wallet={wallet} onClose={()=>setReview(null)}/>}
   {intents.filter(i=>i.id!==review?.id).map(i=><Button key={i.id} className="block w-full text-start" data-review-of={i.id} onClick={()=>setReview(i)}>{t('wallet.panel.intent',{amount:formatTokenAmount(i.amount,i.decimals,t.language),unit:i.asset,state:i.state==='settled'?t('wallet.usdt.confirmed'):paymentStateLabel(t,i.state)})}</Button>)}
  </div>}
  {error && <Notice problem={error} />}
  {usdt?.error&&ready&&<Notice tone="warning" problem={problemText(usdt.error, t)} />}
  {/* Test USDT from Aave's Sepolia faucet: "Get test coins" above the panel (wallet/TestCoins.tsx). */}

  {(ready||stuck)&&<Section title={t('wallet.panel.settings')}>
   {/* A Mainnet wallet is Ethereum only; a Testnet wallet may move between the test chains while empty. */}
   {state.mode==='testnet'&&<Row label={t('wallet.panel.network')} hint={stuck?t('wallet.panel.networkStuck'):canReplace?t('wallet.usdt.networkTest'):t('wallet.panel.onlyEmpty')}>
    <Segmented label={t('wallet.usdt.networkLabel')} value={pending??network} disabled={busy||!canReplace} options={[{value:'sepolia',label:'Sepolia'},{value:'evm-local',label:t('wallet.usdt.localChain')}]} onChange={choose}/>
   </Row>}
   {pending&&<Block>
    <input aria-label={t('wallet.usdt.rpcInput')} className={`${input} font-mono text-xs`} value={provider} onChange={e=>setProvider(e.target.value)} {...exactText}/>
    <input aria-label={t('wallet.usdt.tokenContract')} placeholder={t('wallet.usdt.tokenContractPlaceholder')} className={`${input} font-mono text-xs`} value={token} onChange={e=>setToken(e.target.value.trim())} {...exactText}/>
    <ButtonGroup><Button variant="primary" disabled={busy||!token} loading={running==='switch'} onClick={()=>void run(async()=>{await use(pending,{provider,token});setPending(null);},'switch')}>{t('wallet.usdt.switchNetwork')}</Button><Button onClick={()=>setPending(null)}>{t('common.cancel')}</Button></ButtonGroup>
   </Block>}
   {ready&&<><Row label={t('wallet.usdt.rpcProvider')} hint={<><Truncate className="font-mono">{usdt.provider??''}</Truncate>{t('wallet.usdt.seesAddress')}</>}/>
   <Row label={t('wallet.usdt.token')} hint={<><Truncate className="font-mono">{usdt.token??''}</Truncate>{t(usdt.chainId===1?'wallet.usdt.decimalsFreeze':'wallet.usdt.decimals',{count:String(usdt.decimals)})}</>}/>
   <BackupRows name="USDT" busy={busy} running={running} run={run} canReplace={canReplace} focusFirst={backupNow}
    reveal={()=>wallet.usdtReveal()} exportBackup={pw=>wallet.usdtExportBackup(pw)}
    restorePhrase={mnemonic=>use(network,{provider:usdt.provider,token:usdt.token,mnemonic})} restoreFile={(text,pw)=>wallet.usdtRestoreBackup(text,pw)}/></>}
  </Section>}
 </div>;
}
