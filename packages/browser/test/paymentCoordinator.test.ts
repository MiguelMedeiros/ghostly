import { describe,it,expect,vi } from 'vitest';
import type { PaymentAdapter, PaymentTarget } from '@ghostly/core';
import { PaymentCoordinator, type SavedIntent, type IntentRepository } from '../src/engine/paymentAdapters/coordinator';
// covers: payments.chat.reconcile, payments.chat.review
const target=():PaymentTarget=>({method:'arkade',network:'regtest',provider:'http://127.0.0.1:43010',asset:'BTC',unit:'sat',address:'tark1testdestination',expiresAt:Date.now()+60000});
function fixture(){
 const records=new Map<string,SavedIntent>();
 const repo:IntentRepository={get:async id=>structuredClone(records.get(id)),list:async()=>structuredClone([...records.values()]),reviews:async()=>structuredClone([...records.values()].map(v=>v.review)),put:async v=>{records.set(v.review.id,structuredClone(v));},cancel:async id=>{const v=records.get(id);if(!v||v.review.state!=='pending')throw new Error('already submitted');v.review.state='cancelled';return structuredClone(v);},claim:async id=>{const v=records.get(id);if(!v||v.review.state!=='pending')throw new Error('already submitted');v.review.state='submitted';return structuredClone(v);}};
 const adapter:PaymentAdapter={method:'arkade',prepare:vi.fn(async()=>({fee:1,prepared:{immutable:'same transaction'}})),execute:vi.fn(async()=>({txid:'existing transaction',settled:true})),reconcile:vi.fn(async()=>({txid:'existing transaction',settled:true}))};
 return{repo,adapter,coordinator:new PaymentCoordinator(repo,[adapter]),records};
}
describe('payment intent authorization and recovery',()=>{
 it('does not execute on prepare or cancel',async()=>{const f=fixture();const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});expect(r.state).toBe('pending');await f.coordinator.cancel(r.id);await expect(f.coordinator.approve(r.id)).rejects.toThrow();expect(f.adapter.execute).not.toHaveBeenCalled();});
 it('atomically admits only one spender across coordinator instances',async()=>{const f=fixture();const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});const other=new PaymentCoordinator(f.repo,[f.adapter]);await Promise.allSettled([f.coordinator.approve(r.id),other.approve(r.id)]);expect(f.adapter.execute).toHaveBeenCalledTimes(1);expect(f.records.get(r.id)?.review.state).toBe('settled');});
 it('never executes if persistence fails',async()=>{const f=fixture();const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});f.repo.claim=async()=>{throw new Error('disk full');};await expect(f.coordinator.approve(r.id)).rejects.toThrow('disk full');expect(f.adapter.execute).not.toHaveBeenCalled();});
 it('reconciles after timeout/restart without retrying the spend or changing methods',async()=>{const f=fixture();vi.mocked(f.adapter.execute).mockRejectedValue(new Error('lost response'));const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob',requestId:'request',linkId:'same authenticated chat'});expect((await f.coordinator.approve(r.id)).state).toBe('unknown');const restarted=new PaymentCoordinator(f.repo,[f.adapter]);await expect(restarted.approve(r.id)).rejects.toThrow();await expect(restarted.prepare(target(),100,2,{payee:'Bob',requestId:'request',linkId:'same authenticated chat'})).rejects.toThrow('already');expect((await restarted.reconcile(r.id)).state).toBe('settled');expect(f.adapter.execute).toHaveBeenCalledTimes(1);expect(f.adapter.reconcile).toHaveBeenCalledTimes(1);});
 it('rejects expired review, non-integer amounts, wrong asset and excess fees',async()=>{const f=fixture();await expect(f.coordinator.prepare(target(),1.5,2,{payee:'Bob'})).rejects.toThrow();await expect(f.coordinator.prepare({...target(),expiresAt:Date.now()-1},100,2,{payee:'Bob'})).rejects.toThrow();await expect(f.coordinator.prepare({...target(),asset:'USD' as 'BTC'},100,2,{payee:'Bob'})).rejects.toThrow();await expect(f.coordinator.prepare(target(),100,0,{payee:'Bob'})).rejects.toThrow('fee');const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});f.records.get(r.id)!.review.expiresAt=Date.now()-1;await expect(f.coordinator.approve(r.id)).rejects.toThrow('expired');expect(f.adapter.execute).not.toHaveBeenCalled();});
});
describe('outcomes that must not turn into a second payment',()=>{
 it('a failure before anything was signed is final, and then the request can be paid again',async()=>{
  const {PaymentPreflightError}=await import('@ghostly/core');
  const f=fixture();vi.mocked(f.adapter.execute).mockRejectedValueOnce(new PaymentPreflightError('not enough funds'));
  const context={payee:'Bob',requestId:'r',linkId:'l'};
  const first=await f.coordinator.prepare(target(),100,2,context);
  expect(await f.coordinator.approve(first.id)).toMatchObject({state:'failed',error:'not enough funds'});
  const second=await f.coordinator.prepare(target(),100,2,context);
  expect((await f.coordinator.approve(second.id)).state).toBe('settled');
 });
 it('a double click approves once',async()=>{
  const f=fixture();const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});
  const [a,b]=await Promise.all([f.coordinator.approve(r.id),f.coordinator.approve(r.id)]);
  expect(a).toEqual(b);expect(f.adapter.execute).toHaveBeenCalledTimes(1);
 });
 it('a settled or pending review is never reconciled into a new spend, and an unknown one is only checked',async()=>{
  const f=fixture();const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});
  expect((await f.coordinator.reconcile(r.id)).state).toBe('pending');
  await f.coordinator.approve(r.id);
  expect((await f.coordinator.reconcile(r.id)).state).toBe('settled');
  expect(f.adapter.reconcile).not.toHaveBeenCalled();
  vi.mocked(f.adapter.reconcile).mockRejectedValueOnce(new Error('offline'));
  f.records.get(r.id)!.review.state='unknown';
  expect(await f.coordinator.reconcile(r.id)).toMatchObject({state:'unknown',error:expect.stringContaining('No second payment')});
  expect(f.adapter.execute).toHaveBeenCalledTimes(1);
 });
 it('a fee the adapter reports above the limit, or a method nobody handles, stops before saving anything',async()=>{
  const f=fixture();vi.mocked(f.adapter.prepare).mockResolvedValueOnce({fee:5,prepared:{}});
  await expect(f.coordinator.prepare(target(),100,2,{payee:'Bob'})).rejects.toThrow('fee exceeds');
  await expect(f.coordinator.prepare({...target(),method:'cashu'},100,2,{payee:'Bob'})).rejects.toThrow('unavailable');
  await expect(f.coordinator.prepare(target(),100,-1,{payee:'Bob'})).rejects.toThrow('maximum fee');
  expect(f.records.size).toBe(0);
 });
});
describe('a status check that changes nothing',()=>{
 /** A payment on its way: approved, its first check made (it now reads "not yet confirmed"). */
 async function onItsWay(){
  const records=fixture(),changed=vi.fn();
  vi.mocked(records.adapter.execute).mockResolvedValue({txid:'t',settled:false});
  vi.mocked(records.adapter.reconcile).mockResolvedValue({txid:'t',settled:false,pending:true});
  const coordinator=new PaymentCoordinator(records.repo,[records.adapter],changed);
  const r=await coordinator.prepare(target(),100,2,{payee:'Bob'});
  await coordinator.approve(r.id);await coordinator.reconcile(r.id);
  const put=vi.spyOn(records.repo,'put');changed.mockClear();
  return{...records,coordinator,changed,put,id:r.id};
 }
 it('writes nothing and tells nobody, round after round',async()=>{
  const f=await onItsWay();
  for(let i=0;i<5;i++)expect(await f.coordinator.reconcile(f.id)).toMatchObject({state:'submitted',error:expect.any(String)});
  expect(f.adapter.reconcile).toHaveBeenCalledTimes(6);
  expect(f.put).not.toHaveBeenCalled();
  expect(f.changed).not.toHaveBeenCalled();
 });
 it('a new state, a new error or something the adapter learned is still written and told',async()=>{
  const f=await onItsWay();
  // Learned in place, as Cashu keeps a token it recovered: saved with the intent.
  vi.mocked(f.adapter.reconcile).mockImplementationOnce(async(_review,prepared)=>{(prepared as {token?:string}).token='recovered';return{txid:'t',settled:false,pending:true};});
  await f.coordinator.reconcile(f.id);
  expect(f.records.get(f.id)?.prepared).toMatchObject({token:'recovered'});
  vi.mocked(f.adapter.reconcile).mockRejectedValueOnce(new Error('offline'));
  expect((await f.coordinator.reconcile(f.id)).state).toBe('unknown');
  vi.mocked(f.adapter.reconcile).mockResolvedValueOnce({txid:'t',settled:true});
  expect((await f.coordinator.reconcile(f.id)).state).toBe('settled');
  expect(f.put).toHaveBeenCalledTimes(3);
  expect(f.changed.mock.calls.map(([review])=>review.state)).toEqual(['submitted','unknown','settled']);
 });
});
describe('reviews no Approve can send any more',()=>{
 it('an abandoned review past its expiry is cancelled as Cancel does, and stays in the store; a fresh one is not',async()=>{
  const f=fixture();const release=vi.fn(async()=>{});f.adapter.release=release;
  const old=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});
  const fresh=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});
  f.records.get(old.id)!.review.expiresAt=Date.now()-1;
  expect((await f.coordinator.dropStale()).map(r=>r.id)).toEqual([old.id]);
  expect(f.records.get(old.id)?.review.state).toBe('cancelled');
  expect(release).toHaveBeenCalledOnce();
  expect(f.records.get(fresh.id)?.review.state).toBe('pending');
  expect(f.adapter.execute).not.toHaveBeenCalled();
 });
 it('a review of a request paid some other way goes; one approved, on its way or of unknown outcome is never touched',async()=>{
  const f=fixture();
  const reviews=await Promise.all(['a','b','c','d'].map(requestId=>f.coordinator.prepare(target(),100,2,{payee:'Bob',requestId,linkId:'l'})));
  f.records.get(reviews[1].id)!.review.state='submitted';
  f.records.get(reviews[2].id)!.review.state='unknown';
  f.records.get(reviews[3].id)!.review.state='settled';
  for(const r of reviews.slice(1))f.records.get(r.id)!.review.expiresAt=Date.now()-1;
  const dropped=await f.coordinator.dropStale(Date.now(),r=>r.requestId==='a'||r.requestId==='b');
  expect(dropped.map(r=>r.requestId)).toEqual(['a']);
  expect(['b','c','d'].map(id=>[...f.records.values()].find(v=>v.review.requestId===id)?.review.state)).toEqual(['submitted','unknown','settled']);
 });
});
describe('news while the payment is being asked about',()=>{
 /** A gate an adapter call waits on, opened by the test. */
 const gate=()=>{let open!:()=>void;const opened=new Promise<void>(r=>{open=r;});return{open,opened};};
 it('the contact taking it while Approve is still asking the mint settles it at once, not at the next poll',async()=>{
  const f=fixture(),asking=gate(),seen=gate();
  // Approve sends the token and asks the mint, which reads it not taken yet; the contact takes it meanwhile.
  vi.mocked(f.adapter.execute).mockImplementationOnce(async()=>{seen.open();await asking.opened;return{txid:'t',settled:false};});
  vi.mocked(f.adapter.reconcile).mockResolvedValue({txid:'t',settled:true});
  const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});
  const approved=f.coordinator.approve(r.id);
  await seen.opened;
  const news=f.coordinator.reconcile(r.id);
  asking.open();
  expect((await approved).state).toBe('submitted');
  expect((await news).state).toBe('settled');
  expect(f.records.get(r.id)?.review.state).toBe('settled');
  expect(f.adapter.reconcile).toHaveBeenCalledOnce();
 });
 it('news during a status check asks once more after it, and news from several callers meanwhile shares that one',async()=>{
  const f=fixture(),asking=gate(),seen=gate();
  vi.mocked(f.adapter.execute).mockResolvedValue({txid:'t',settled:false});
  const r=await f.coordinator.prepare(target(),100,2,{payee:'Bob'});
  await f.coordinator.approve(r.id);
  vi.mocked(f.adapter.reconcile).mockImplementationOnce(async()=>{seen.open();await asking.opened;return{txid:'t',settled:false,pending:true};}).mockResolvedValue({txid:'t',settled:true});
  const poll=f.coordinator.reconcile(r.id);
  await seen.opened;
  const [a,b]=[f.coordinator.reconcile(r.id),f.coordinator.reconcile(r.id)];
  asking.open();
  expect((await poll).state).toBe('submitted');
  expect([(await a).state,(await b).state]).toEqual(['settled','settled']);
  expect(f.adapter.reconcile).toHaveBeenCalledTimes(2);
 });
});
