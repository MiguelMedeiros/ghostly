import { engineError, engineText } from "@ghostly/core";
import { STORES, openDb, store, transact, wrap } from "../../shared/idb";
import { openRow, openRows, sealRow } from "../sealedRows";
import type { IntentRepository, SavedIntent } from "./coordinator";
/**
 * A USDT payment is one transaction at one account nonce. Another payment from the same account and chain that is
 * submitted or of unknown outcome holds its nonce until it confirms. A review made after it was sent took the next
 * nonce and may go at once. One made before (or read from an RPC that had not seen it yet) has the same or a lower
 * nonce: sent, it would replace the earlier transaction or be dropped, so it is refused. A row with no nonce refuses.
 */
function nonceTaken(review:SavedIntent["review"],intents:SavedIntent[]):boolean {
  if(review.method!=="usdt")return false;
  const from=review.evm?.from?.toLowerCase(), nonce=review.evm?.nonce;
  return intents.some(({review:other})=>other.id!==review.id && other.method==="usdt" && other.chainId===review.chainId && other.evm?.from?.toLowerCase()===from && ["submitted","unknown"].includes(other.state)
    && !(typeof nonce==="number" && typeof other.evm?.nonce==="number" && nonce>other.evm.nonce));
}
/**
 * A Cashu review's swap and token are sealed when the profile is encrypted (sealedRows): they are read here opened.
 * `claim` and `cancel` change only the review, so they put back the row as it was read, sealed fields and all.
 */
export const intentRepository: IntentRepository = {
  async get(id) { return openRow(STORES.intents,await wrap<SavedIntent | undefined>((await store(STORES.intents,"readonly")).get(id))); },
  async list() { return openRows(STORES.intents,await wrap<SavedIntent[]>((await store(STORES.intents,"readonly")).getAll())); },
  // A review is never sealed, only what was prepared for it: read for the reviews alone, nothing is opened.
  async reviews() { return (await wrap<SavedIntent[]>((await store(STORES.intents,"readonly")).getAll())).map(({review})=>review); },
  async put(intent) { const row=await sealRow(STORES.intents,intent); await transact([STORES.intents],s=>{s[STORES.intents].put(row);}); },
  async claim(id) {
    const tx=(await openDb()).transaction(STORES.intents,"readwrite");
    return new Promise<SavedIntent>((resolve,reject)=>{
      let saved:SavedIntent;
      let reason=engineText("alreadySubmitted");
      const request=tx.objectStore(STORES.intents).getAll();
      request.onsuccess=()=>{
        const intents:SavedIntent[]=request.result;
        saved=intents.find(item=>item.review.id===id)!;
        if(!saved || saved.review.state!=="pending") {tx.abort();return;}
        const duplicate=saved.review.requestId && intents.some(({review})=>review.id!==id && review.requestId===saved.review.requestId && review.linkId===saved.review.linkId && ["submitted","settled","unknown"].includes(review.state));
        if(duplicate){tx.abort();return;}
        if(nonceTaken(saved.review,intents)){reason=engineText("sentAfterReview");tx.abort();return;}
        saved.review={...saved.review,state:"submitted",error:undefined,submittedAt:Date.now()};
        tx.objectStore(STORES.intents).put(saved);
      };
      tx.oncomplete=()=>resolve(openRow(STORES.intents,saved));
      tx.onabort=tx.onerror=()=>reject(new Error(reason));
    });
  },
  async cancel(id) {
    const tx=(await openDb()).transaction(STORES.intents,"readwrite");
    return new Promise<SavedIntent>((resolve,reject)=>{
      let saved:SavedIntent;
      const request=tx.objectStore(STORES.intents).get(id);
      request.onsuccess=()=>{
        saved=request.result;
        if(!saved || saved.review.state!=="pending"){tx.abort();return;}
        saved.review={...saved.review,state:"cancelled"};
        tx.objectStore(STORES.intents).put(saved);
      };
      tx.oncomplete=()=>resolve(openRow(STORES.intents,saved));
      tx.onabort=tx.onerror=()=>reject(engineError("cannotCancelSubmitted"));
    });
  },
};
/** Key for a wallet that needs no password: its seed is protected like the Cashu proofs in the same database. */
export function newDeviceKey():string {return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/=+$/,"");}
export interface EncryptedSeed {version:1;salt:number[];iv:number[];ciphertext:number[]}
async function passwordKey(password:string,salt:Uint8Array<ArrayBuffer>) {
  const material=await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"PBKDF2",hash:"SHA-256",salt,iterations:600000},material,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
export async function sealSeed(seed:string,password:string):Promise<EncryptedSeed> {
  if(password.length<12)throw new Error("Use at least 12 characters for the wallet password");
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv},await passwordKey(password,salt),new TextEncoder().encode(seed));
  return {version:1,salt:[...salt],iv:[...iv],ciphertext:[...new Uint8Array(ciphertext)]};
}
export async function unsealSeed(seed:EncryptedSeed,password:string):Promise<string> {
  if(seed.version!==1)throw new Error("Unsupported wallet backup version");
  try {return new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:new Uint8Array(seed.iv)},await passwordKey(password,new Uint8Array(seed.salt)),new Uint8Array(seed.ciphertext)));}
  catch {throw new Error("Could not unlock the wallet. Check the password and backup.");}
}
