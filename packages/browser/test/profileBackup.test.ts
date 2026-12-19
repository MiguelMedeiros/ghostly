import "fake-indexeddb/auto";
import { beforeEach, expect, it, vi } from "vitest";
import { STORES, openDb, transact, wrap } from "../src/shared/idb";
import { setStorageProfile } from "../../../apps/ui/src/lib/storage";
import { listProfiles } from "../../../apps/ui/src/lib/profiles";
import { createProfileBackup, restoreHandoffBundle, restoreProfileBackup, writeProfileBackup } from "../../../apps/ui/src/lib/profileBackup";
import { memorySink } from "../src/backup/stream";
import { forgetRatchets } from "../src/shared/restoredRows";
// covers: backup.profile.file, backup.passphrase-rules, backup.envelope, profiles.delete, profiles.lock, devices.push

class FakeStorage {
  entries = new Map<string, string>();
  get length() { return this.entries.size; }
  key(i: number) { return [...this.entries.keys()][i] ?? null; }
  getItem(k: string) { return this.entries.get(k) ?? null; }
  setItem(k: string, v: string) { this.entries.set(k, v); }
  removeItem(k: string) { this.entries.delete(k); }
}
let storage: FakeStorage;
beforeEach(() => {
  storage = new FakeStorage();
  setStorageProfile("");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  Object.defineProperty(globalThis, "window", { value: { dispatchEvent: vi.fn(), location: { hash: "", reload: vi.fn() } }, configurable: true });
});

/** A bundle's bytes as text, to look for what must not be readable in it. */
const textOf = (bundle: Uint8Array) => new TextDecoder("latin1").decode(bundle);

async function makeArkDatabase(walletId: string) {
  const request = indexedDB.open(`ghostly-ark-${walletId}`, 3);
  request.onupgradeneeded = () => {
    for (const name of ["vtxos", "utxos", "transactions", "walletState", "contracts", "contractsCollections"]) request.result.createObjectStore(name, { keyPath: "id" });
    request.transaction!.objectStore("vtxos").put({ id: "vtxo-1", value: 5000n });
  };
  (await wrap(request)).close();
}
async function readAll(dbName: string, store: string) {
  const db = await wrap(indexedDB.open(dbName));
  try { return await wrap(db.transaction(store, "readonly").objectStore(store).getAll()); } finally { db.close(); }
}

it("backs up a whole profile and restores it as a new one, wallets relocated and nothing secret leaked", async () => {
  storage.setItem("ghostly_0123456789abcdef0123456789abcdef", JSON.stringify({ id: "0123456789abcdef0123456789abcdef", mySeedB64: "c2VlZA", peerPubKeyB64: "peer", encKeyB64: "ZW5j", messages: [] }));
  storage.setItem("ghostly_app_settings", JSON.stringify({ colorTheme: "purple", defaultNickname: "Miguel", backupS3: { accessKeyId: "AKIA", secretAccessKey: "top-secret" } }));
  await openDb();
  await makeArkDatabase("wallet-old");
  await transact([STORES.links, STORES.messages, STORES.files, STORES.settings, STORES.intents], (s) => {
    s[STORES.links].put({ id: "link1", seedB64: "seed", peerPubKeyZ32: "peer" });
    s[STORES.messages].put({ linkId: "link1", id: "m1", text: "hello" });
    s[STORES.files].put({ id: "link1-in-f", linkId: "link1", blob: new Blob([new Uint8Array([1, 2, 3, 250])], { type: "application/octet-stream" }), createdAt: 1 });
    s[STORES.settings].put({ config: { walletId: "wallet-old", network: "bitcoin" }, seed: { version: 1 }, deviceKey: "dk" }, "arkWallet");
    s[STORES.settings].put({ nick: "Miguel", holdStorage: { s3: { endpoint: "https://s3.example", accessKeyId: "AKIA", secretAccessKey: "peer-side-secret" }, space: "abcdefghijklmnop" } }, "settings");
    s[STORES.intents].put({ review: { id: "i1", state: "submitted", method: "arkade" }, prepared: {} });
  });

  const bundle = await createProfileBackup("a long backup passphrase");
  expect(textOf(bundle).split("\n")[0], "the clear header says only how to open it").toMatch(/^\{"format":"ghostly-backup","version":2,"protection":"passphrase","kdf":\{"name":"PBKDF2-SHA256","iterations":600000,"salt":"[\w-]{22}"\},"cipher":\{"name":"AES-256-GCM","nonce":"[\w-]{10}"\}\}$/);
  expect(textOf(bundle)).not.toContain("top-secret");
  expect(textOf(bundle), "the peer's copy of the storage credentials stays out too").not.toContain("peer-side-secret");
  expect(textOf(bundle)).not.toContain("hello");
  expect(textOf(bundle)).not.toContain("link1");
  await expect(restoreProfileBackup(bundle, "not the passphrase")).rejects.toThrow("Wrong passphrase");

  const restored = await restoreProfileBackup(bundle, "a long backup passphrase");
  expect(restored.name).toBe("Personal (restored)");
  expect(listProfiles().map((p) => p.id)).toEqual(["", restored.id]);
  const db = `ghostly_${restored.id}`;
  expect(await readAll(db, STORES.messages)).toEqual([{ linkId: "link1", id: "m1", text: "hello" }]);
  const [file] = await readAll(db, STORES.files) as { blob: Blob }[];
  expect(new Uint8Array(await file.blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 250]));
  const [intent] = await readAll(db, STORES.intents) as { review: { state: string } }[];
  expect(intent.review.state, "an unfinished attempt cannot authorize a new send").toBe("unknown");
  const [wallet] = await readAll(db, STORES.settings) as { config: { walletId: string }; deviceKey: string }[];
  expect(wallet.config.walletId).not.toBe("wallet-old");
  expect(wallet.deviceKey).toBe("dk");
  const [vtxo] = await readAll(`ghostly-ark-${wallet.config.walletId}`, "vtxos") as { value: bigint }[];
  expect(vtxo.value).toBe(5000n);
  expect(JSON.parse(storage.getItem(`ghostly_${restored.id}_app_settings`)!)).toEqual({ colorTheme: "purple", defaultNickname: "Miguel" });
  expect(storage.getItem(`ghostly_${restored.id}_0123456789abcdef0123456789abcdef`)).toContain("peerPubKeyB64");
});

it("the push subscription moves in a handoff (it names its device), and stays out of a backup", async () => {
  await openDb();
  const wake = { endpoint: "https://fcm.googleapis.com/fcm/send/phone", p256dh: "p", auth: "a", vapid: { publicKey: "v", privateKey: "k" }, device: "P".repeat(43) };
  await transact([STORES.settings], (s) => { s[STORES.settings].put({ nick: "Miguel", wake }, "settings"); });
  const settingsIn = async (ns: string) => ((await readAll(`ghostly_${ns}`, STORES.settings)) as { nick?: string; wake?: unknown }[]).find((row) => row.nick === "Miguel");
  const sink = memorySink();
  await writeProfileBackup(sink, { passphrase: null, handoff: true });
  await restoreHandoffBundle(sink.bytes(), "stagedhandoff");
  expect((await settingsIn("stagedhandoff"))?.wake).toEqual(wake);
  const restored = await restoreProfileBackup(await createProfileBackup("a long backup passphrase"), "a long backup passphrase");
  expect((await settingsIn(restored.id))?.wake).toBeUndefined();
});

it("a chat's ratchet (WISP 4xx) is in neither a backup nor a handoff; the rest of the chat is", async () => {
  await openDb();
  const ratchetState = { v: 1, others: [], skipped: [{ s: "sid", d: "dh", n: 3, k: "a kept key", at: 1 }], retired: [], heard: { floor: true } };
  await transact([STORES.links], (s) => { s[STORES.links].put({ id: "link1", seedB64: "seed", peerPubKeyZ32: "peer", ratchetState }); });
  const linkIn = async (ns: string) => ((await readAll(`ghostly_${ns}`, STORES.links)) as { id: string; ratchetState?: unknown }[]).find((row) => row.id === "link1");
  const sink = memorySink();
  await writeProfileBackup(sink, { passphrase: null, handoff: true });
  expect(textOf(sink.bytes())).not.toContain("a kept key");
  await restoreHandoffBundle(sink.bytes(), "stagedratchet");
  expect(await linkIn("stagedratchet")).toMatchObject({ id: "link1", seedB64: "seed" });
  expect((await linkIn("stagedratchet"))?.ratchetState).toBeUndefined();
  const restored = await restoreProfileBackup(await createProfileBackup(null), undefined);
  expect((await linkIn(restored.id))?.ratchetState).toBeUndefined();
});

it("a restored headless profile drops every chat's ratchet, from a backup made before backups left it out", async () => {
  await openDb();
  await transact([STORES.links], (s) => {
    s[STORES.links].put({ id: "kept", seedB64: "seed", peerPubKeyZ32: "peer", ratchetState: { v: 1 } });
    s[STORES.links].put({ id: "plain", seedB64: "seed2", peerPubKeyZ32: "peer2" });
  });
  await forgetRatchets();
  await forgetRatchets();
  const db = await openDb();
  const rows = await wrap(db.transaction(STORES.links, "readonly").objectStore(STORES.links).getAll()) as { id: string; ratchetState?: unknown }[];
  expect(rows.filter((r) => r.id === "kept" || r.id === "plain").map((r) => [r.id, r.ratchetState])).toEqual([["kept", undefined], ["plain", undefined]]);
  expect(rows.find((r) => r.id === "kept")).toMatchObject({ seedB64: "seed" });
});

it("a new profile's question for a name stays with it: neither a backup nor a handoff carries it", async () => {
  storage.setItem("ghostly_app_settings", JSON.stringify({ colorTheme: "purple" }));
  storage.setItem("ghostly_name_step", "ask");
  await openDb();
  const sink = memorySink();
  await writeProfileBackup(sink, { passphrase: null, handoff: true });
  await restoreHandoffBundle(sink.bytes(), "stagedname");
  expect(storage.getItem("ghostly_stagedname_name_step"), "a device added to the profile is not a new profile").toBeNull();
  expect(storage.getItem("ghostly_stagedname_app_settings")).not.toBeNull();
  const restored = await restoreProfileBackup(await createProfileBackup("a long backup passphrase"), "a long backup passphrase");
  expect(storage.getItem(`ghostly_${restored.id}_name_step`), "nor is a restored one").toBeNull();
  expect(storage.getItem("ghostly_name_step"), "the profile itself still asks").toBe("ask");
});

it("a TURN server's credential moves in a handoff and stays out of a backup; its address and username stay", async () => {
  await openDb();
  const turn = { urls: "turn:turn.example.org:3478", username: "ghost", credential: "turn-credential-secret" };
  await transact([STORES.settings], (s) => { s[STORES.settings].put({ nick: "Miguel", iceServers: [turn] }, "settings"); });
  const settingsIn = async (ns: string) => ((await readAll(`ghostly_${ns}`, STORES.settings)) as { nick?: string; iceServers?: unknown }[]).find((row) => row.nick === "Miguel");
  const sink = memorySink();
  await writeProfileBackup(sink, { passphrase: null, handoff: true });
  await restoreHandoffBundle(sink.bytes(), "stagedturn");
  expect((await settingsIn("stagedturn"))?.iceServers).toEqual([turn]);
  const restored = await restoreProfileBackup(await createProfileBackup("a long backup passphrase"), "a long backup passphrase");
  expect((await settingsIn(restored.id))?.iceServers).toEqual([{ urls: "turn:turn.example.org:3478", username: "ghost" }]);
});

it("ecash comes back marked as a copy to check with its mint; ecash a payment holds is left to that payment", async () => {
  await openDb();
  const proof = (secret: string, extra: Record<string, unknown> = {}) => ({ mint: "https://mint.example", id: "009a1f293253e41e", amount: 64, secret, C: "02ab", ...extra });
  await transact([STORES.proofs], (s) => {
    s[STORES.proofs].put(proof("free"));
    s[STORES.proofs].put(proof("in-a-melt", { reserved: true }));
  });
  const restored = await restoreProfileBackup(await createProfileBackup("a long backup passphrase"), "a long backup passphrase");
  const proofs = await readAll(`ghostly_${restored.id}`, STORES.proofs) as { secret: string; unchecked?: boolean; reserved?: boolean }[];
  expect(proofs.find((p) => p.secret === "free")).toMatchObject({ amount: 64, unchecked: true });
  expect(proofs.find((p) => p.secret === "in-a-melt")).toEqual(proof("in-a-melt", { reserved: true }));
  // The profile it was copied from is as it was.
  expect((await readAll("ghostly", STORES.proofs) as { unchecked?: boolean }[]).some((p) => p.unchecked)).toBe(false);
});

it("a handoff moves ecash and swaps as they are: nothing is marked to check again as a restored copy is", async () => {
  await openDb();
  const proof = (secret: string, extra: Record<string, unknown> = {}) => ({ mint: "https://mint.example", id: "009a1f293253e41e", amount: 64, secret, C: "02ab", ...extra });
  const swap = { id: "swap1", kind: "receive", mint: "https://mint.example", amount: 32, createdAt: 1 };
  await transact([STORES.proofs, STORES.swaps], (s) => {
    s[STORES.proofs].put(proof("moving"));
    s[STORES.swaps].put(swap);
  });
  const sink = memorySink();
  await writeProfileBackup(sink, { passphrase: null, handoff: true });
  await restoreHandoffBundle(sink.bytes(), "stagedmoney");
  const proofs = await readAll("ghostly_stagedmoney", STORES.proofs) as { secret: string }[];
  expect(proofs.find((p) => p.secret === "moving")).toEqual(proof("moving"));
  expect(await readAll("ghostly_stagedmoney", STORES.swaps)).toEqual([swap]);
});

it("a file kept in file storage travels in the bundle; one whose bytes are not all here keeps its record only", async () => {
  const { fileBytes } = await import("../src/shared/fileBytes");
  const { SMALL_FILE_BYTES } = await import("../src/shared/fileBytes");
  await openDb();
  const bytes = await fileBytes();
  await bytes.append("link2-in-small", 0, new Uint8Array([9, 8, 7]));
  await bytes.close("link2-in-small");
  await transact([STORES.files], (s) => {
    s[STORES.files].put({ id: "link2-in-small", linkId: "link2", bytes: bytes.kind, createdAt: 1, metadata: { name: "a.png", size: 3, mime: "image/png", timestamp: 1 } });
    // A transfer that never finished: no bytes of it are on this device.
    s[STORES.files].put({ id: "link2-in-large", linkId: "link2", bytes: bytes.kind, createdAt: 1, metadata: { name: "b.bin", size: SMALL_FILE_BYTES + 1, mime: "", timestamp: 1 } });
  });
  const restored = await restoreProfileBackup(await createProfileBackup("a long backup passphrase"), "a long backup passphrase");
  const db = `ghostly_${restored.id}`;
  const files = await readAll(db, STORES.files) as { id: string; blob?: Blob }[];
  const small = files.find((f) => f.id === "link2-in-small")!, large = files.find((f) => f.id === "link2-in-large")!;
  expect(new Uint8Array(await small.blob!.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
  expect(small.blob!.type).toBe("image/png");
  expect(large.blob).toBeUndefined();
  expect(await readAll(db, STORES.fileChunks), "the pieces are not copied twice").toEqual([]);
});

it("deletes another profile completely, after an optional backup of it, and never the active or first one", async () => {
  const { createProfile, activeProfileId } = await import("../../../apps/ui/src/lib/profiles");
  const { deleteProfile, profileSummary } = await import("../../../apps/ui/src/lib/profileData");
  const work = createProfile("Work");
  // Work's data, made the way its own session would.
  storage.setItem(`ghostly_${work.id}_fedcba9876543210fedcba9876543210`, JSON.stringify({ id: "x", mySeedB64: "s", peerPubKeyB64: "p", encKeyB64: "e", messages: [] }));
  await makeArkDatabase("wallet-work");
  const request = indexedDB.open(`ghostly_${work.id}`, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("settings").put({ config: { walletId: "wallet-work" } }, "arkWallet");
    db.createObjectStore("proofs", { keyPath: "secret" }).put({ secret: "a", amount: 64 });
    db.createObjectStore("services", { keyPath: "id" }).put({ id: "atlas" });
  };
  (await wrap(request)).close();
  storage.setItem("ghostly_0123456789abcdef0123456789abcdef", JSON.stringify({ id: "y", mySeedB64: "s", peerPubKeyB64: "keep", encKeyB64: "e", messages: [] }));

  expect(await profileSummary(work.id)).toEqual({ chats: 1, cashuSats: 64, wallets: ["Ark"], services: 1, withdrawalSats: 0, escrows: 0, removalsPending: 0 });
  const bundle = await createProfileBackup("a long backup passphrase", work.id);
  expect(textOf(bundle)).toContain("ghostly-backup");

  await expect(deleteProfile("")).rejects.toThrow("first profile");
  await deleteProfile(work.id);
  expect(listProfiles().map((p) => p.id)).toEqual([""]);
  expect([...storage.entries.keys()].some((k) => k.includes(work.id))).toBe(false);
  expect(storage.getItem("ghostly_0123456789abcdef0123456789abcdef"), "other profiles stay").toContain("keep");
  const names = (await indexedDB.databases()).map((d) => d.name);
  expect(names).not.toContain(`ghostly_${work.id}`);
  expect(names).not.toContain("ghostly-ark-wallet-work");
  expect(activeProfileId()).toBe("");

  // And the backup made before deleting brings it all back.
  const back = await restoreProfileBackup(bundle, "a long backup passphrase");
  expect(back.name).toBe("Work (restored)");
  expect(await profileSummary(back.id)).toMatchObject({ chats: 1, cashuSats: 64, wallets: ["Ark"], services: 1 });
});

it("a restored copy never shares an Ark database with its original, and deleting it leaves the original's alone", async () => {
  const { registerProfile } = await import("../../../apps/ui/src/lib/profiles");
  const { deleteProfile } = await import("../../../apps/ui/src/lib/profileData");
  // The original, in the first profile: an Ark wallet whose database this device has.
  await makeArkDatabase("wallet-original");
  await transact([STORES.settings], (s) => { s[STORES.settings].put({ config: { walletId: "wallet-original" }, seed: { version: 1 } }, "arkWallet-retired-1"); });
  // A bundle made where that wallet had never opened its database: only the record travels.
  const other = registerProfile("abcdefghij", "Elsewhere");
  const request = indexedDB.open(`ghostly_${other.id}`, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore("settings").put({ config: { walletId: "wallet-original" }, seed: { version: 1 } }, "arkWallet"); };
  (await wrap(request)).close();
  const bundle = await createProfileBackup("a long backup passphrase", other.id);

  const copy = await restoreProfileBackup(bundle, "a long backup passphrase");
  const [record] = await readAll(`ghostly_${copy.id}`, STORES.settings) as { config: { walletId: string } }[];
  expect(record.config.walletId, "a fresh id even without a database to copy").not.toBe("wallet-original");

  // "Elsewhere" still names the original's wallet: deleting it must not take that database away.
  await deleteProfile(other.id);
  await deleteProfile(copy.id);
  expect((await indexedDB.databases()).map((d) => d.name)).toContain("ghostly-ark-wallet-original");
});

it("a profile running in another tab is not deleted, and nothing of it is touched", async () => {
  const { registerProfile } = await import("../../../apps/ui/src/lib/profiles");
  const { deleteProfile } = await import("../../../apps/ui/src/lib/profileData");
  const busy = registerProfile("klmnopqrst", "Busy");
  storage.setItem(`ghostly_${busy.id}_app_settings`, "{}");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { locks: { query: async () => ({ held: [{ name: `ghostly-peer-${busy.id}` }] }) } }, configurable: true });
  try {
    await expect(deleteProfile(busy.id)).rejects.toThrow("open in another window");
  } finally {
    if (previous) Object.defineProperty(globalThis, "navigator", previous); else Reflect.deleteProperty(globalThis, "navigator");
  }
  expect(listProfiles().map((p) => p.id)).toContain(busy.id);
  expect(storage.getItem(`ghostly_${busy.id}_app_settings`)).toBe("{}");
});

it("a delete refused because another connection holds the profile's database deletes nothing, even once that connection closes", async () => {
  const { registerProfile } = await import("../../../apps/ui/src/lib/profiles");
  const { deleteProfile } = await import("../../../apps/ui/src/lib/profileData");
  const held = registerProfile("heldprofil", "Held");
  storage.setItem(`ghostly_${held.id}_app_settings`, "{}");
  const request = indexedDB.open(`ghostly_${held.id}`, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore("settings").put({ nick: "Held" }, "settings"); };
  (await wrap(request)).close();
  // A connection that does not close when asked (a backup of that profile made from another tab, say).
  const holder = await wrap(indexedDB.open(`ghostly_${held.id}`));
  await expect(deleteProfile(held.id)).rejects.toThrow("This profile is open in another window. Close it, then try again.");
  holder.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(listProfiles().map((p) => p.id)).toContain(held.id);
  expect(storage.getItem(`ghostly_${held.id}_app_settings`)).toBe("{}");
  expect(await readAll(`ghostly_${held.id}`, "settings"), "its database is still there once the holder lets go").toEqual([{ nick: "Held" }]);

  // Tried again with nothing holding it, it all goes.
  await deleteProfile(held.id);
  expect(listProfiles().map((p) => p.id)).not.toContain(held.id);
  expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(`ghostly_${held.id}`);
});

it("a backup of a wallet whose database cannot be read fails instead of leaving the wallet out", async () => {
  const { registerProfile } = await import("../../../apps/ui/src/lib/profiles");
  const broken = registerProfile("uvwxyzabcd", "Broken");
  const request = indexedDB.open(`ghostly_${broken.id}`, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore("settings").put({ config: { walletId: "wallet-odd" } }, "arkWallet"); };
  (await wrap(request)).close();
  // A database under the wallet's name that is not an Ark wallet's.
  const odd = indexedDB.open("ghostly-ark-wallet-odd", 1);
  odd.onupgradeneeded = () => { odd.result.createObjectStore("something-else"); };
  (await wrap(odd)).close();
  await expect(createProfileBackup("a long backup passphrase", broken.id)).rejects.toThrow("Could not read the Ark wallet");
});

it("a locked profile is backed up or deleted from another one only with its lock password, and new profiles keep the lock", async () => {
  const { registerProfile, createProfile, settingsKeyFor } = await import("../../../apps/ui/src/lib/profiles");
  const { deleteProfile } = await import("../../../apps/ui/src/lib/profileData");
  const { hashPassword } = await import("../../../apps/ui/src/lib/settings");
  const lockScreen = { enabled: true, passwordHash: await hashPassword("hunter2 hunter2"), timeoutMinutes: 5 };
  const locked = registerProfile("lockedprof", "Locked");
  storage.setItem(settingsKeyFor(locked.id), JSON.stringify({ lockScreen }));

  await expect(createProfileBackup("a long backup passphrase", locked.id)).rejects.toThrow("lock password");
  await expect(createProfileBackup("a long backup passphrase", locked.id, "wrong")).rejects.toThrow("lock password");
  expect(textOf(await createProfileBackup("a long backup passphrase", locked.id, "hunter2 hunter2"))).toContain("ghostly-backup");
  await expect(deleteProfile(locked.id, "wrong")).rejects.toThrow("lock password");
  expect(listProfiles().map((p) => p.id)).toContain(locked.id);
  await deleteProfile(locked.id, "hunter2 hunter2");
  expect(listProfiles().map((p) => p.id)).not.toContain(locked.id);

  // Locking the first profile, then making a new one: the new one is locked the same way.
  storage.setItem(settingsKeyFor(""), JSON.stringify({ lockScreen, language: "pt" }));
  const fresh = createProfile("Fresh");
  expect(JSON.parse(storage.getItem(settingsKeyFor(fresh.id))!).lockScreen).toEqual(lockScreen);
});

it("a wallet parked by the other wallet mode travels in the backup and gets a fresh id too", async () => {
  const { registerProfile } = await import("../../../apps/ui/src/lib/profiles");
  const parkedOwner = registerProfile("parkedprof", "Parked");
  const request = indexedDB.open(`ghostly_${parkedOwner.id}`, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore("settings").put({ config: { walletId: "wallet-parked", network: "mutinynet" } }, "arkWallet-mode-testnet"); };
  (await wrap(request)).close();
  const copy = await restoreProfileBackup(await createProfileBackup("a long backup passphrase", parkedOwner.id), "a long backup passphrase");
  const db = await wrap(indexedDB.open(`ghostly_${copy.id}`));
  try {
    const parked = await wrap(db.transaction("settings").objectStore("settings").get("arkWallet-mode-testnet")) as { config: { walletId: string } };
    expect(parked.config.walletId).not.toBe("wallet-parked");
  } finally { db.close(); }
});
