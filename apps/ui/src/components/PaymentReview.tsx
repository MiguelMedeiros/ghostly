import {useEffect,useId,useRef,useState} from 'react';
import {flushSync} from 'react-dom';
import { canTakeFocus, focusInPlace, focusLost, working } from "../lib/focus";
import {parseEngineError,walletNetworkOf,type PaymentReview as Review} from '@ghostly/core';
import type {WalletPlatform} from '../lib/platform';
import {useI18n} from '../contexts/I18nContext';
import {formatAt} from '../lib/time';
import {NetworkTag,satsIn,unitFor} from './NetworkTag';
import {ConfirmRealMoney} from './ConfirmRealMoney';
import { formatAmount, formatTokenAmount } from "../lib/amount";
import { paymentStateLabel, railLine } from "./paymentWords";
import { InfoButton } from "./layout/Section";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";


/**
 * Gone out: submitted or settled, or failed only after it went (the contact refused it, or it was taken back, and its
 * sats came back). A refusal can beat Approve's answer over a live link; the payment's bubble says how it ended then.
 */
const wentOut=(review:Review)=>review.state==='submitted'||review.state==='settled'||(review.state==='failed'&&(!!review.returned||parseEngineError(review.error??'')?.code==='paymentTakenBack'));

/**
 * A payment before it goes out, and its status after: the amount, the fee, the destination, and which money it is.
 * Test money says so and goes on Approve; real money says so, and Approve first asks once more, in words, before
 * anything is sent. Nothing leaves the wallet until that confirmation. `onSent`, when given, is called once an approved
 * payment has gone out (`wentOut`: even when it came back already), so a chat's sheet can close and leave its status
 * to the chat's bubble; one that failed before it went, or whose outcome is not known, stays here with its error.
 * `to`: whom a chat's payment goes to, said in place of its address (a Cashu payment's is only an id: the request's, or
 * the contact's key).
 */
export function PaymentReview({review:initial,wallet,onClose,onSent,to}:{review:Review;wallet:WalletPlatform;onClose:()=>void;onSent?:()=>void;to?:string}) {
 const {t}=useI18n();
 // `running`: the button pressed (Approve, Cancel, Check), busy while it works; the others wait, disabled.
 const [saved,setReview]=useState(initial),[running,setRunning]=useState<'approve'|'cancel'|'check'|null>(null),busy=running!==null,[error,setError]=useState<Problem|null>(null),[confirming,setConfirming]=useState(false),[feeWhy,setFeeWhy]=useState(false);
 const feeWhyId=useId();
 const review=wallet.getState()?.intents?.find(i=>i.id===saved.id)??saved;
 const token=review.method==='usdt';
 const network=walletNetworkOf(review.network),real=network==='mainnet',unit=token?review.asset:satsIn(t,network);
 const shown=token?formatTokenAmount(review.amount,review.decimals,t.language):formatAmount(review.amount, t.language);
 const run=async(action:()=>Promise<Review>,key:NonNullable<typeof running>):Promise<Review|null>=>{if(busy)return null;setRunning(key);setError(null);try{const next=await action();setReview(next);return next;}catch(e){setError(e instanceof Error?problemText(e, t, 'generic', network):{tone:'error',title:t('payments.review.error.update')});return null;}finally{setRunning(null);}};
 // Only the real-money step says so: the engine refuses a Mainnet approval without it.
 const approve=()=>void run(()=>wallet.approvePayment(review.id,real),'approve').then(next=>{setConfirming(false);if(next&&wentOut(next))onSent?.();});
 // Busy, not disabled, while it works: a disabled button drops the keys to the page, and they stay there on a refusal.
 const press=(key:NonNullable<typeof running>)=>running===key?working(true):{disabled:busy};
 const button='rounded-lg px-3 py-2 max-md:min-h-11 text-xs font-semibold bg-surface-hover text-text-primary focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40 data-[loading]:opacity-80 data-[loading]:cursor-progress';
 const status=token&&review.state==='settled'?'confirmed':review.state;
 const blocks=review.evm?.confirmations??2;
 // It takes the place of the button that opened it (Review payment, Send, an open payment), and Approve's row takes
 // other buttons after it: the focus would fall to the page. Its title takes it then, in place, so the keys go on from
 // here and a screen reader says what it is. Not when the focus is somewhere else. A button that opened it and stays,
 // disabled now (a request's Review payment), has lost the focus as well.
 const title=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{if(focusLost())focusInPlace(title.current);},[review.state]);
 // Close takes it away with its focus. A holder that puts the focus somewhere itself (a chat's bubble) has done so once
 // `onClose` is drawn; else it goes back to this payment's own button in a wallet's list (`data-review-of`, shown again),
 // or to the nearest button before the review (a Send form's, or the card's own when the payment left the list), not to
 // the page.
 const root=useRef<HTMLElement>(null);
 const close=()=>{
  const place=root.current?.parentElement,before:Element[]=[];
  for(let e=root.current?.previousElementSibling;e;e=e.previousElementSibling)before.push(e);
  flushSync(onClose);
  if(!place||!focusLost())return;
  const opener=Array.from(place.querySelectorAll<HTMLElement>('[data-review-of]')).find(b=>b.dataset.reviewOf===review.id);
  const last=before.map(e=>(e.matches('button')?[e as HTMLElement]:Array.from(e.querySelectorAll<HTMLElement>('button'))).filter(b=>!(b as HTMLButtonElement).disabled&&canTakeFocus(b)).pop()).find(Boolean);
  const next=[opener,last].find(canTakeFocus);
  if(next)focusInPlace(next);
 };
 return <section ref={root} aria-label={t('payments.review.label')} className="rounded-xl border border-border p-3 space-y-3" data-testid="payment-review" data-network={network}>
  <h3 ref={title} tabIndex={-1} className="text-text-primary text-sm font-semibold flex items-center gap-2 flex-wrap focus:outline-none">{review.state==='pending'?t('payments.review.title.pending'):t('payments.review.title.status')}<NetworkTag network={network} testId="review-network"/></h3>
  <p className="text-xl font-semibold text-text-primary">{shown} <span className="text-xs font-normal">{unitFor(t,unit,review.amount)}</span></p>
  <p className="text-xs text-text-secondary" data-testid="review-rail">{railLine(t,review.method,review.network)}</p>
  <p className="text-xs text-text-secondary" data-testid="review-money">{real?t('payments.review.money.mainnet'):t('payments.review.money.testnet')}</p>
  <dl className="text-xs text-text-secondary space-y-2 break-all">
   <div><dt className="text-text-muted">{t('payments.review.destination')}</dt>{to?<dd data-testid="review-destination"><bdi>{to}</bdi></dd>:<dd className="font-mono" data-testid="review-destination">{review.address}</dd>}</div>
   <div><dt className="text-text-muted">{token?t('payments.review.gasLimit'):t('payments.review.fee')}</dt><dd>{token?`${formatTokenAmount(review.fee,18,t.language)} / ${formatTokenAmount(review.feeCap,18,t.language)} ETH`:`${formatAmount(review.fee,t.language)} / ${formatAmount(review.feeCap,t.language)} ${unitFor(t,unit,review.feeCap)}`}</dd></div>
   {!token&&<div><dt className="text-text-muted">{t('payments.review.total')}</dt><dd>{formatAmount(review.amount+review.fee, t.language)} {unitFor(t,unit,review.amount+review.fee)}</dd></div>}
   <div><dt className="text-text-muted">{t('payments.review.status')}</dt><dd aria-live="polite" data-testid="review-status">{paymentStateLabel(t,status)}</dd></div>
  </dl>
  <details className="text-xs text-text-secondary"><summary className="cursor-pointer text-text-muted max-md:min-h-11 max-md:py-3.5">{t('payments.review.details')}</summary><dl className="space-y-2 pt-2 break-all"><div><dt>{t('payments.review.payee')}</dt><dd>{review.payee}</dd></div><div><dt>{t('payments.review.provider')}</dt><dd>{review.provider}</dd></div><div><dt>{t('payments.review.expires')}</dt><dd>{formatAt(review.expiresAt, { dateStyle: "medium", timeStyle: "short" }, t.language)}</dd></div>{token&&<><div><dt>{t('payments.review.tokenChain')}</dt><dd>{t('payments.review.tokenChainValue',{token:review.token??'',chain:review.chainId??'',decimals:review.decimals??''})}</dd></div><div><dt>{t('payments.review.gasNonce')}</dt><dd>{review.evm?.gasLimit} / {review.evm?.nonce}</dd></div><div><dt>{t('payments.review.feePerGas')}</dt><dd>{review.evm?.maxFeePerGas} / {review.evm?.maxPriorityFeePerGas}</dd></div></>}{review.txid&&<div><dt>{t('payments.review.transaction')}</dt><dd>{review.txid}</dd></div>}</dl></details>
  {token&&<p className="text-[11px] text-text-muted">{review.asset==='TEST-USDT'?t('payments.review.note.usdtTest',{blocks}):t('payments.review.note.usdt',{blocks})}</p>}
  {review.method==='arkade'&&<p className="text-[11px] text-text-muted">{real?t('payments.review.note.arkReal'):t('payments.review.note.arkTest')}</p>}
  {review.method==='bark'&&<p className="text-[11px] text-text-muted">{t('payments.review.note.bark')}</p>}
  {review.method==='spark'&&<p className="text-[11px] text-text-muted" data-testid="review-spark-note">{review.network==='bitcoin'?t('payments.review.note.sparkReal'):t('payments.review.note.sparkTest')}</p>}
  {review.method==='bitcoin'&&<p className="text-[11px] text-text-muted">{t('payments.review.note.bitcoin')}</p>}
  {review.method==='fedimint'&&<p className="text-[11px] text-text-muted">{t('payments.review.note.fedimint')}</p>}
  {review.method==='cashu'&&<p className="text-[11px] text-text-muted">{t('payments.review.note.cashu')}</p>}
  {/* A refusal says what came back, short; why the mint kept some of it is behind the ⓘ. */}
  {review.error&&<div className="flex items-start gap-1.5"><Notice problem={problemText(review.error,t,'generic',network)} testId="review-error" className="text-xs min-w-0 flex-1 break-words"/>{!!review.returned?.fee&&<InfoButton open={feeWhy} onToggle={()=>setFeeWhy(!feeWhy)} controls={feeWhyId} testId="review-returned-info" className="-mt-0.5"/>}</div>}
  {feeWhy&&!!review.returned?.fee&&<p id={feeWhyId} className="text-xs text-text-secondary" data-testid="review-returned-text">{t('payments.review.returnedInfo',{fee:formatAmount(review.returned.fee,t.language),unit})}</p>}{error&&<Notice problem={error}/>}
  {review.state==='pending'&&confirming&&<ConfirmRealMoney what={`${shown} ${unitFor(t,unit,review.amount)}`} busy={busy} onSend={approve} onBack={()=>setConfirming(false)}/>}
  <div className="flex gap-2 flex-wrap">{review.state==='pending'?<>{!confirming&&<button className={`${button} !bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] !text-on-accent`} data-testid="review-approve" {...press('approve')} onClick={()=>{if(busy)return;if(real)setConfirming(true);else approve();}}>{t('payments.review.approve')}</button>}<button className={button} {...press('cancel')} onClick={()=>void run(()=>wallet.cancelPayment(review.id),'cancel')}>{t('common.cancel')}</button></>:<>{['submitted','unknown'].includes(review.state)&&<button className={button} {...press('check')} onClick={()=>void run(()=>wallet.reconcilePayment(review.id),'check')}>{t('payments.review.check')}</button>}<button className={button} onClick={close}>{t('common.close')}</button></>}</div>
 </section>;
}
