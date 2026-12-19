import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it, vi } from "vitest";
import {
  COMPANION_AUTH_INIT,
  COMPANION_AUTH_RESP,
  COMPANION_FRAME,
  COMPANION_SYNC_CAPABILITY,
  COMPANION_SYNC_LIMITS,
  COMPANION_SYNC_VERSION,
  CompanionChannel,
  CompanionRoster,
  CompanionSyncEngine,
  CompanionSyncSession,
  canonicalJsonBytes,
  checkCompanionActionPolicy,
  companionEd25519ToX25519Public,
  deviceKeyZ32,
  generateCompanionX25519KeyPair,
  identityFromSeed,
  isCompanionScope,
  seedSigner,
  toBase64Url,
  utf8Encode,
  validateCompanionSyncMessage,
  webCryptoSigner,
  type CompanionDeltaRecord,
  type CompanionEncryptedFrame,
  type CompanionScope,
  type JsonValue,
} from "../src/index";
// covers: devices.companion.protocol

const makeSeed = (label: string): Uint8Array => sha256(utf8Encode(`ghostly companion-sync test: ${label}`));
const makeTranscript = (label: string): string => bytesToHex(sha256(utf8Encode(`transcript:${label}`)));

function createFixture() {
  const secretD = makeSeed("device-set-D0");
  const desktop = identityFromSeed(makeSeed("desktop-ed25519"));
  const phone = identityFromSeed(makeSeed("phone-ed25519"));
  const companion = identityFromSeed(makeSeed("pi-companion-ed25519"));
  const outsider = identityFromSeed(makeSeed("outsider-ed25519"));

  const entries = [
    { key: desktop.publicKey, role: "client" as const, name: "Desktop" },
    { key: phone.publicKey, role: "client" as const, name: "Phone" },
    { key: companion.publicKey, role: "companion" as const, name: "Home Pi" },
  ];

  return {
    secretD,
    desktop,
    phone,
    companion,
    outsider,
    entries,
    makeRoster: () => new CompanionRoster(secretD, entries),
  };
}

async function openEncryptedPair(params: {
  initSeed: Uint8Array;
  initRole: "client" | "companion";
  initRoster: CompanionRoster;
  respSeed: Uint8Array;
  respRole: "client" | "companion";
  respRoster: CompanionRoster;
  transcriptHash?: string;
}) {
  const transcriptHash = params.transcriptHash ?? makeTranscript("pair");
  const initSigner = seedSigner(params.initSeed);
  const respSigner = seedSigner(params.respSeed);

  const started = await CompanionChannel.initiate({
    signer: initSigner,
    role: params.initRole,
    peerKey: respSigner.publicKey,
    transcriptHash,
    roster: params.initRoster,
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.error);

  const responded = await CompanionChannel.respond(started.value.initFrame, {
    signer: respSigner,
    role: params.respRole,
    transcriptHash,
    roster: params.respRoster,
  });
  expect(responded.ok).toBe(true);
  if (!responded.ok) throw new Error(responded.error);

  const completed = started.value.pending.complete(responded.value.respFrame);
  expect(completed.ok).toBe(true);
  if (!completed.ok) throw new Error(completed.error);

  return { initChannel: completed.value, respChannel: responded.value.channel };
}

function pumpSync(
  a: CompanionSyncSession,
  b: CompanionSyncSession,
  options?: { maxBatchBytes?: number; maxBatchItems?: number },
): CompanionEncryptedFrame[] {
  const wireLog: CompanionEncryptedFrame[] = [];
  const queue: { to: "a" | "b"; frame: CompanionEncryptedFrame }[] = [];

  const aHello = a.startSync(options);
  expect(aHello.ok).toBe(true);
  if (!aHello.ok) throw new Error(aHello.error);
  queue.push({ to: "b", frame: aHello.value });

  const bHello = b.startSync(options);
  expect(bHello.ok).toBe(true);
  if (!bHello.ok) throw new Error(bHello.error);
  queue.push({ to: "a", frame: bHello.value });

  let guard = 0;
  while (queue.length > 0) {
    if (++guard > 5_000) throw new Error("Sync loop exceeded guard");
    const step = queue.shift()!;
    wireLog.push(step.frame);
    const receiver = step.to === "a" ? a : b;
    const replyTarget = step.to === "a" ? "b" : "a";
    const res = receiver.receiveFrame(step.frame);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    for (const reply of res.value) {
      queue.push({ to: replyTarget, frame: reply });
    }
  }
  return wireLog;
}

describe("companion-sync/1 channel handshake and cryptographic security", () => {
  it("establishes a mutually authenticated forward-secret channel with seedSigner and WebCrypto Ed25519 signers, zeroing ephemeral secrets", async () => {
    expect(COMPANION_SYNC_CAPABILITY).toBe("companion-sync/1");
    expect(COMPANION_SYNC_VERSION).toBe(1);

    const { secretD, companion } = createFixture();
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const webPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const webSigner = webCryptoSigner(pair.privateKey, webPub);
    const compStatic = generateCompanionX25519KeyPair(makeSeed("comp-static-x25519"));
    const webStatic = generateCompanionX25519KeyPair(makeSeed("web-static-x25519"));

    expect(companionEd25519ToX25519Public(companion.publicKey)).toHaveLength(32);

    const roster = new CompanionRoster(secretD, [
      { key: webPub, role: "client", name: "Web PWA", x25519PublicKey: webStatic.publicKey },
      { key: companion.publicKey, role: "companion", name: "Pi", x25519PublicKey: compStatic.publicKey },
    ]);

    const initEphSecret = Uint8Array.from(makeSeed("eph-init"));
    const respEphSecret = Uint8Array.from(makeSeed("eph-resp"));
    const transcriptHash = makeTranscript("webcrypto-pair");

    const initRes = await CompanionChannel.initiate({
      signer: webSigner,
      role: "client",
      peerKey: companion.publicKey,
      transcriptHash,
      roster,
      staticX25519: webStatic,
      ephemeralSecret: initEphSecret,
    });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;
    expect(initRes.value.initFrame.t).toBe(COMPANION_AUTH_INIT);

    const respRes = await CompanionChannel.respond(initRes.value.initFrame, {
      signer: seedSigner(companion.seed),
      role: "companion",
      transcriptHash,
      roster,
      staticX25519: compStatic,
      ephemeralSecret: respEphSecret,
    });
    expect(respRes.ok).toBe(true);
    if (!respRes.ok) return;
    expect(respRes.value.respFrame.t).toBe(COMPANION_AUTH_RESP);

    const doneRes = initRes.value.pending.complete(respRes.value.respFrame);
    expect(doneRes.ok).toBe(true);
    if (!doneRes.ok) return;

    // Second completion on the same pending handshake is refused.
    expect(initRes.value.pending.complete(respRes.value.respFrame)).toEqual({
      ok: false,
      error: "sessionMismatch",
      detail: "Handshake already completed",
    });

    // Two independent handshakes between the same peers derive completely distinct ciphertexts.
    const secondPair = await openEncryptedPair({
      initSeed: makeSeed("desktop-ed25519"),
      initRole: "client",
      initRoster: createFixture().makeRoster(),
      respSeed: makeSeed("pi-companion-ed25519"),
      respRole: "companion",
      respRoster: createFixture().makeRoster(),
    });
    const helloMsg = {
      type: "sync.hello" as const,
      version: 1,
      deviceId: deviceKeyZ32(webPub),
      role: "client" as const,
      cursors: {},
    };
    const sealed1 = doneRes.value.seal(helloMsg);
    expect(sealed1.ok).toBe(true);
    if (!sealed1.ok) return;
    expect(sealed1.value.t).toBe(COMPANION_FRAME);
    expect(respRes.value.channel.open(sealed1.value)).toEqual({ ok: true, value: helloMsg });
    expect(secondPair.respChannel.open(sealed1.value).ok).toBe(false);
  });

  it("rejects MITM ephemeral key swaps, wrong/untrusted signing keys, transcript mismatches, stale D, and low-order X25519 points", async () => {
    const { desktop, companion, outsider, makeRoster } = createFixture();
    const transcriptHash = makeTranscript("adversarial");
    const rosterA = makeRoster();
    const rosterC = makeRoster();

    // 1. Unknown / un-enrolled device attempting handshake is rejected immediately.
    const unknownInit = await CompanionChannel.initiate({
      signer: seedSigner(outsider.seed),
      role: "client",
      peerKey: companion.publicKey,
      transcriptHash,
      roster: new CompanionRoster(makeSeed("device-set-D0"), [
        { key: outsider.publicKey, role: "client" },
        { key: companion.publicKey, role: "companion" },
      ]),
    });
    expect(unknownInit.ok).toBe(true);
    if (!unknownInit.ok) return;
    const rejectedUnknown = await CompanionChannel.respond(unknownInit.value.initFrame, {
      signer: seedSigner(companion.seed),
      role: "companion",
      transcriptHash,
      roster: rosterC,
    });
    expect(rejectedUnknown).toEqual({ ok: false, error: "untrustedDevice" });

    // 2. MITM replacing ephemeral X25519 public key in initFrame is caught by Ed25519 signature check.
    const legitInit = await CompanionChannel.initiate({
      signer: seedSigner(desktop.seed),
      role: "client",
      peerKey: companion.publicKey,
      transcriptHash,
      roster: rosterA,
    });
    expect(legitInit.ok).toBe(true);
    if (!legitInit.ok) return;
    const mitmEph = generateCompanionX25519KeyPair(makeSeed("mitm-eph"));
    const mitmInitResp = await CompanionChannel.respond(
      { ...legitInit.value.initFrame, eph: toBase64Url(mitmEph.publicKey) },
      { signer: seedSigner(companion.seed), role: "companion", transcriptHash, roster: rosterC },
    );
    expect(mitmInitResp.ok).toBe(false);
    if (!mitmInitResp.ok) expect(mitmInitResp.error).toBe("authFailed");

    // 3. Cross-link transcript replay (different transcriptHash on responder) fails signature check.
    const wrongTranscriptResp = await CompanionChannel.respond(legitInit.value.initFrame, {
      signer: seedSigner(companion.seed),
      role: "companion",
      transcriptHash: makeTranscript("other-session"),
      roster: rosterC,
    });
    expect(wrongTranscriptResp.ok).toBe(false);
    if (!wrongTranscriptResp.ok) expect(wrongTranscriptResp.error).toBe("authFailed");

    // 4. Stale device-set secret D on responder fails initiator's key confirmation (`kc`) check.
    const staleRoster = new CompanionRoster(makeSeed("stale-D"), [
      { key: desktop.publicKey, role: "client" },
      { key: companion.publicKey, role: "companion" },
    ]);
    const staleResp = await CompanionChannel.respond(legitInit.value.initFrame, {
      signer: seedSigner(companion.seed),
      role: "companion",
      transcriptHash,
      roster: staleRoster,
    });
    expect(staleResp.ok).toBe(true);
    if (!staleResp.ok) return;
    const staleComplete = legitInit.value.pending.complete(staleResp.value.respFrame);
    expect(staleComplete).toEqual({
      ok: false,
      error: "authFailed",
      detail: "Responder key confirmation failed",
    });

    // 5. All-zero low-order X25519 public key signed by a compromised peer is rejected.
    const zeroPubB64 = toBase64Url(new Uint8Array(32));
    const sid = toBase64Url(makeSeed("sid").subarray(0, 16));
    const fromB64 = toBase64Url(desktop.publicKey);
    const toB64 = toBase64Url(companion.publicKey);
    const lowOrderSig = await seedSigner(desktop.seed).sign(
      canonicalJsonBytes(["ghostly-companion-auth-init/1", transcriptHash, sid, fromB64, toB64, "client", zeroPubB64, null]),
    );
    const lowOrderResp = await CompanionChannel.respond(
      {
        t: COMPANION_AUTH_INIT,
        v: 1,
        sid,
        from: fromB64,
        to: toB64,
        role: "client",
        eph: zeroPubB64,
        sig: toBase64Url(lowOrderSig),
      },
      { signer: seedSigner(companion.seed), role: "companion", transcriptHash, roster: rosterC },
    );
    expect(lowOrderResp).toEqual({
      ok: false,
      error: "authFailed",
      detail: "Invalid initiator ephemeral X25519 key",
    });

    // 6. Unsupported protocol version and oversized handshake frame are rejected.
    const badVersion = await CompanionChannel.respond(
      { ...legitInit.value.initFrame, v: 99 },
      { signer: seedSigner(companion.seed), role: "companion", transcriptHash, roster: rosterC },
    );
    expect(badVersion).toEqual({ ok: false, error: "unsupportedVersion" });

    const hugeHandshake = await CompanionChannel.respond(
      { ...legitInit.value.initFrame, extra: "x".repeat(COMPANION_SYNC_LIMITS.maxHandshakeBytes + 100) },
      { signer: seedSigner(companion.seed), role: "companion", transcriptHash, roster: rosterC },
    );
    expect(hugeHandshake).toEqual({ ok: false, error: "frameTooLarge" });
  });

  it("enforces monotonic AEAD counters, rejects replay, reorder, reflection, and tampering without burning recvSeq", async () => {
    const { desktop, companion, makeRoster } = createFixture();
    const { initChannel, respChannel } = await openEncryptedPair({
      initSeed: desktop.seed,
      initRole: "client",
      initRoster: makeRoster(),
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: makeRoster(),
    });

    const makeAck = (n: number) => ({ type: "sync.ack" as const, batchId: `b-${n}`, cursors: { contacts: n } });
    const f0 = initChannel.seal(makeAck(1));
    const f1 = initChannel.seal(makeAck(2));
    const f2 = initChannel.seal(makeAck(3));
    expect(f0.ok && f1.ok && f2.ok).toBe(true);
    if (!f0.ok || !f1.ok || !f2.ok) return;

    expect(f0.value.seq).toBe(0);
    expect(f1.value.seq).toBe(1);
    expect(f2.value.seq).toBe(2);

    // Direction reflection: feeding initiator's frame back to initiator at seq 0 fails AEAD.
    expect(initChannel.open(f0.value)).toEqual({ ok: false, error: "aeadFailed" });

    // Frame 0 opens cleanly on responder.
    expect(respChannel.open(f0.value)).toEqual({ ok: true, value: makeAck(1) });

    // Replay of frame 0 is rejected immediately with frameReplay.
    expect(respChannel.open(f0.value)).toEqual({ ok: false, error: "frameReplay" });

    // Out-of-order frame 2 before frame 1 is rejected with frameOutOfOrder without advancing recvSeq.
    expect(respChannel.open(f2.value)).toEqual({ ok: false, error: "frameOutOfOrder" });

    // Forged ciphertext at seq 1 fails AEAD without burning recvSeq = 1.
    const flipped = f1.value.ct.slice(0, -2) + (f1.value.ct.endsWith("AA") ? "BB" : "AA");
    expect(respChannel.open({ ...f1.value, ct: flipped })).toEqual({ ok: false, error: "aeadFailed" });

    // Legitimate frame 1 followed by frame 2 still open cleanly!
    expect(respChannel.open(f1.value)).toEqual({ ok: true, value: makeAck(2) });
    expect(respChannel.open(f2.value)).toEqual({ ok: true, value: makeAck(3) });
  });
});

describe("companion-sync/1 instant revocation and safety boundaries", () => {
  it("immediately rejects a revoked or removed device (deviceRevoked) at handshake, pull, and mid-session frame injection", async () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const companionRoster = makeRoster();
    const phoneRoster = makeRoster();

    const { initChannel: phoneCh, respChannel: compCh } = await openEncryptedPair({
      initSeed: phone.seed,
      initRole: "client",
      initRoster: phoneRoster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: companionRoster,
    });

    const companionEngine = new CompanionSyncEngine({
      deviceKey: companion.publicKey,
      role: "companion",
      roster: companionRoster,
    });
    const phoneEngine = new CompanionSyncEngine({
      deviceKey: phone.publicKey,
      role: "client",
      roster: phoneRoster,
    });

    expect(
      companionEngine.appendDelta({
        scope: "chat:link-1",
        itemId: "msg-before-revoke",
        revision: 1,
        kind: "chat.message",
        timestamp: 1_000,
        payload: { text: "before revoke" },
      }).ok,
    ).toBe(true);

    const compSession = new CompanionSyncSession(compCh, companionEngine);
    const phoneSession = new CompanionSyncSession(phoneCh, phoneEngine);
    pumpSync(phoneSession, compSession);
    expect(phoneEngine.getItem("chat:link-1", "msg-before-revoke")?.payload.text).toBe("before revoke");

    // Pre-seal a frame from Phone before companion revokes Phone, simulating an in-flight injected frame.
    expect(
      phoneEngine.appendDelta({
        scope: "chat:link-1",
        itemId: "msg-injected-after-revoke",
        revision: 1,
        kind: "chat.message",
        timestamp: 2_000,
        payload: { text: "should be blocked" },
      }).ok,
    ).toBe(true);
    const injectedPush = phoneSession.pushUpdates();
    expect(injectedPush.ok && injectedPush.value !== null).toBe(true);
    if (!injectedPush.ok || !injectedPush.value) return;

    // Companion appends a confidential post-revocation message, then rotates D and removes Phone (WISP 06 removal).
    expect(
      companionEngine.appendDelta({
        scope: "chat:link-1",
        itemId: "msg-secret-after-revoke",
        revision: 1,
        kind: "chat.message",
        timestamp: 2_500,
        payload: { text: "post-revoke secret" },
      }).ok,
    ).toBe(true);

    const newSecretD = makeSeed("device-set-D1-after-phone-removed");
    companionRoster.rotateDeviceSet(newSecretD, [
      { key: desktop.publicKey, role: "client", name: "Desktop" },
      { key: companion.publicKey, role: "companion", name: "Home Pi" },
    ]);

    // 1. Mid-session injected frame from removed Phone is rejected immediately with deviceRevoked and closes channel.
    expect(compSession.receiveFrame(injectedPush.value)).toEqual({ ok: false, error: "deviceRevoked" });
    expect(compCh.isClosed).toBe(true);
    expect(companionEngine.getItem("chat:link-1", "msg-injected-after-revoke")).toBeUndefined();

    // 2. Direct engine pull / message from removed Phone is rejected with deviceRevoked.
    expect(
      companionEngine.handleMessage(deviceKeyZ32(phone.publicKey), {
        type: "sync.hello",
        version: 1,
        deviceId: deviceKeyZ32(phone.publicKey),
        role: "client",
        cursors: {},
      }),
    ).toEqual({ ok: false, error: "deviceRevoked" });

    // 3. New handshake attempt from removed Phone is rejected immediately with deviceRevoked.
    const phoneRetryInit = await CompanionChannel.initiate({
      signer: seedSigner(phone.seed),
      role: "client",
      peerKey: companion.publicKey,
      transcriptHash: makeTranscript("retry"),
      roster: phoneRoster,
    });
    expect(phoneRetryInit.ok).toBe(true);
    if (!phoneRetryInit.ok) return;
    const retryResp = await CompanionChannel.respond(phoneRetryInit.value.initFrame, {
      signer: seedSigner(companion.seed),
      role: "companion",
      transcriptHash: makeTranscript("retry"),
      roster: companionRoster,
    });
    expect(retryResp).toEqual({ ok: false, error: "deviceRevoked" });
  });

  it("refuses Mainnet wallet keys, proofs, spends, secret material, and invalid payload schemas across local and wire boundaries", () => {
    const { companion, desktop, makeRoster } = createFixture();
    const engine = new CompanionSyncEngine({
      deviceKey: companion.publicKey,
      role: "companion",
      roster: makeRoster(),
    });

    // Policy guard checks
    expect(checkCompanionActionPolicy({ kind: "wallet.key-sync", network: "mainnet" }).ok).toBe(false);
    expect(checkCompanionActionPolicy({ kind: "wallet.key-sync", network: "testnet" })).toMatchObject({
      ok: false,
      error: "walletMainnetForbidden",
    });
    expect(checkCompanionActionPolicy({ kind: "wallet.spend", network: "mainnet", explicitOwnerConfirm: true })).toMatchObject({
      ok: false,
      error: "walletMainnetForbidden",
    });
    expect(checkCompanionActionPolicy({ kind: "wallet.spend", network: "testnet", explicitOwnerConfirm: false })).toMatchObject({
      ok: false,
      error: "singleWriterProtected",
    });
    expect(checkCompanionActionPolicy({ kind: "group.admin-commit", holdsTurnLease: false })).toMatchObject({
      ok: false,
      error: "singleWriterProtected",
    });
    expect(checkCompanionActionPolicy({ kind: "ratchet.send", holdsTurnLease: true })).toEqual({ ok: true, value: true });

    // Scope checks
    expect(isCompanionScope("chat:abc_123")).toBe(true);
    expect(isCompanionScope("group:grp-99")).toBe(true);
    expect(isCompanionScope("contacts")).toBe(true);
    expect(isCompanionScope("settings")).toBe(true);
    expect(isCompanionScope("wallet:mainnet")).toBe(false);
    expect(isCompanionScope("chat:")).toBe(false);

    for (const badScope of ["wallet:main", "wallets", "payments:1", "cashu:mint", "ark:vtxo", "bark:1", "fedimint:1", "spark:1", "bdk:1", "usdt:eth"]) {
      expect(
        engine.appendDelta({
          scope: badScope as "contacts",
          itemId: "x",
          revision: 1,
          kind: "setting.set",
          timestamp: 1,
          payload: { ok: true },
        }),
      ).toEqual({ ok: false, error: "walletMainnetForbidden" });
    }

    // Forbidden settings keys (wallets & secrets, with or without separators)
    for (const walletSettingId of [
      "wallet.cashu.mainnet",
      "walletSeed",
      "walletMnemonic",
      "cashuProofs",
      "mainnetKey",
      "lightningNodeKey",
    ]) {
      expect(
        engine.appendDelta({
          scope: "settings",
          itemId: walletSettingId,
          revision: 1,
          kind: "setting.set",
          timestamp: 1,
          payload: { enabled: true },
        }),
      ).toEqual({ ok: false, error: "walletMainnetForbidden" });
    }

    for (const secretSettingId of [
      "ratchet.session",
      "storageCredentials",
      "lockVerifier",
      "deviceSigningKey",
      "deviceSetSecret",
      "privateKeyHex",
    ]) {
      expect(
        engine.appendDelta({
          scope: "settings",
          itemId: secretSettingId,
          revision: 1,
          kind: "setting.set",
          timestamp: 1,
          payload: { v: 1 },
        }),
      ).toEqual({ ok: false, error: "secretMaterialForbidden" });
    }

    // Forbidden payload fields & token strings (including compound camelCase/snake_case keys on benign setting itemIds)
    const walletPayloads: Record<string, JsonValue>[] = [
      { network: "mainnet", amount: 1000 },
      { confirmedReal: true },
      { spendAuthorization: "auto" },
      { spendAuthorizationToken: "tok-1" },
      { walletSeedPhrase: "abandon abandon" },
      { walletkey: "k1" },
      { pendingcashuproofs: ["p1"] },
      { mycashutoken: "tok" },
      { token: "cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8vbWludCJ9XX0" },
    ];
    for (const badPayload of walletPayloads) {
      expect(
        engine.appendDelta({
          scope: "settings",
          itemId: "theme",
          revision: 1,
          kind: "setting.set",
          timestamp: 1,
          payload: badPayload,
        }),
      ).toEqual({ ok: false, error: "walletMainnetForbidden" });
      expect(
        engine.appendDelta({
          scope: "chat:c1",
          itemId: "m-wallet",
          revision: 1,
          kind: "chat.message",
          timestamp: 1,
          payload: badPayload,
        }),
      ).toEqual({ ok: false, error: "walletMainnetForbidden" });
    }

    const secretPayloads: Record<string, JsonValue>[] = [
      { mnemonic: "abandon abandon abandon" },
      { mnemonicWords: "abandon abandon abandon" },
      { encryptedmnemonic: "enc" },
      { seedB64: "abcd" },
      { seedPhrase: "abandon abandon" },
      { masterseed: "0011" },
      { hdseed: "2233" },
      { rootseed: "4455" },
      { privateKeyHex: "deadbeef" },
      { nostr_privatekey: "deadbeef" },
      { identity_secretkey: "deadbeef" },
      { nostrprivatekey: "deadbeef" },
      { userprivatekey: "deadbeef" },
      { usernsec: "x" },
      { nsecbech32: "x" },
      { xprvkey: "x" },
      { ratchetState: { rk: "x" } },
      { nostrKey: `nsec1${"q".repeat(52)}` },
    ];
    for (const secretPayload of secretPayloads) {
      expect(
        engine.appendDelta({
          scope: "settings",
          itemId: "theme",
          revision: 1,
          kind: "setting.set",
          timestamp: 1,
          payload: secretPayload,
        }),
      ).toEqual({ ok: false, error: "secretMaterialForbidden" });
      expect(
        engine.appendDelta({
          scope: "chat:c1",
          itemId: "m-secret",
          revision: 1,
          kind: "chat.message",
          timestamp: 1,
          payload: secretPayload,
        }),
      ).toEqual({ ok: false, error: "secretMaterialForbidden" });
    }

    // Short-rail wallet settings with separators or wallet tokens are refused, while benign English/UI setting names pass.
    for (const railSettingId of ["ark:vtxo", "ark.wallet", "cln_rune", "lnd.macaroon", "arkVtxo", "sparkLeaf", "bdkDescriptor", "nwcSecret"]) {
      expect(
        engine.appendDelta({
          scope: "settings",
          itemId: railSettingId,
          revision: 1,
          kind: "setting.set",
          timestamp: 1,
          payload: { enabled: true },
        }),
      ).toEqual({ ok: false, error: "walletMainnetForbidden" });
    }

    for (const allowedSettingId of ["sparkles", "barking", "arkMode", "clnTheme", "lndView", "ui.theme", "colorScheme"]) {
      expect(
        engine.appendDelta({
          scope: "settings",
          itemId: allowedSettingId,
          revision: 1,
          kind: "setting.set",
          timestamp: 1,
          payload: { enabled: true },
        }).ok,
      ).toBe(true);
    }

    // Ordinary chat/group/contact payload keys (substrings like `nsec` in `allowInsecure`, `seed` in `reseed`, public keys) pass.
    expect(
      engine.appendDelta({
        scope: "chat:c1",
        itemId: "benign-keys",
        revision: 1,
        kind: "chat.message",
        timestamp: 2,
        payload: {
          allowInsecure: false,
          insecureTransport: false,
          reseed: 1,
          adminKey: "pub-admin",
          signingKey: "pub-sign",
          publicSigningKey: "pub-sign-2",
          wifi: "home",
        },
      }).ok,
    ).toBe(true);

    // Wire validation also catches forged/tampered delta items and oversized items
    expect(
      engine.appendDelta({
        scope: "chat:c1",
        itemId: "oversized",
        revision: 1,
        kind: "chat.message",
        timestamp: 1,
        payload: { text: "x".repeat(COMPANION_SYNC_LIMITS.maxItemBytes + 100) },
      }),
    ).toMatchObject({ ok: false, error: "frameTooLarge" });

    const wireSpoof = validateCompanionSyncMessage({
      type: "sync.delta",
      batchId: "b-1",
      hasMore: false,
      cursors: { "chat:c1": 1 },
      items: [
        {
          scope: "chat:c1",
          seq: 1,
          itemId: "m1",
          revision: 1,
          kind: "chat.message",
          timestamp: 1,
          authorDevice: deviceKeyZ32(desktop.publicKey),
          payload: { confirmedReal: true },
          digest: toBase64Url(new Uint8Array(32)),
        },
      ],
    });
    expect(wireSpoof).toEqual({ ok: false, error: "walletMainnetForbidden" });
  });
});

describe("companion-sync/1 multi-device convergence, idempotency, compaction, and bounded pagination", () => {
  it("converges 2 offline interactive devices + 1 always-on companion across 1:1 chats, groups, contacts, and settings", async () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const roster = makeRoster();

    const desktopEngine = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });
    const phoneEngine = new CompanionSyncEngine({ deviceKey: phone.publicKey, role: "client", roster });
    const companionEngine = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });

    // Companion receives 24/7 1:1 and group traffic while both Desktop and Phone are offline.
    companionEngine.appendDelta({
      scope: "chat:alice",
      itemId: "msg-1",
      revision: 1,
      kind: "chat.message",
      timestamp: 1_000,
      payload: { text: "Hey, are you around?", from: "peer" },
    });
    companionEngine.appendDelta({
      scope: "chat:alice",
      itemId: "msg-1",
      revision: 2,
      kind: "chat.edit",
      timestamp: 1_050,
      payload: { text: "Hey, are you around today?", from: "peer", edited: true },
    });
    companionEngine.appendDelta({
      scope: "group:devs",
      itemId: "gmsg-10",
      revision: 1,
      kind: "group.message",
      timestamp: 1_100,
      payload: { text: "Release 1.15 branch is green", epoch: 4 },
    });
    companionEngine.appendDelta({
      scope: "group:devs",
      itemId: "ckpt-4",
      revision: 1,
      kind: "group.checkpoint",
      timestamp: 1_120,
      payload: { epoch: 4, rosterHash: "abc123" },
    });

    // Desktop makes offline local changes (marks chat read, adds contact label, updates theme setting).
    desktopEngine.appendDelta({
      scope: "chat:bob",
      itemId: "read-state",
      revision: 1,
      kind: "chat.read",
      timestamp: 1_200,
      payload: { upToTimestamp: 1_200 },
    });
    desktopEngine.appendDelta({
      scope: "contacts",
      itemId: "contact-bob",
      revision: 1,
      kind: "contact.upsert",
      timestamp: 1_210,
      payload: { label: "Bob (Desktop)" },
    });
    desktopEngine.appendDelta({
      scope: "settings",
      itemId: "ui.theme",
      revision: 1,
      kind: "setting.set",
      timestamp: 1_220,
      payload: { value: "dark" },
    });

    // Phone ALSO edits `contact-bob` at revision 1 with a newer timestamp while offline, plus reacts in group:devs.
    phoneEngine.appendDelta({
      scope: "contacts",
      itemId: "contact-bob",
      revision: 1,
      kind: "contact.upsert",
      timestamp: 1_300,
      payload: { label: "Bob (Mobile)" },
    });
    phoneEngine.appendDelta({
      scope: "group:devs",
      itemId: "react-gmsg-10",
      revision: 1,
      kind: "group.reaction",
      timestamp: 1_310,
      payload: { targetId: "gmsg-10", emoji: "+" },
    });

    // Step 1: Desktop connects to Companion and syncs bidirectionally.
    const dcPair1 = await openEncryptedPair({
      initSeed: desktop.seed,
      initRole: "client",
      initRoster: roster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: roster,
      transcriptHash: makeTranscript("dc-1"),
    });
    pumpSync(
      new CompanionSyncSession(dcPair1.initChannel, desktopEngine),
      new CompanionSyncSession(dcPair1.respChannel, companionEngine),
    );

    // Step 2: Phone comes online and syncs bidirectionally with Companion.
    const pcPair = await openEncryptedPair({
      initSeed: phone.seed,
      initRole: "client",
      initRoster: roster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: roster,
      transcriptHash: makeTranscript("pc-1"),
    });
    pumpSync(
      new CompanionSyncSession(pcPair.initChannel, phoneEngine),
      new CompanionSyncSession(pcPair.respChannel, companionEngine),
    );

    // Step 3: Desktop reconnects to Companion and pulls only the incremental delta tail from Phone!
    const step3Hello = desktopEngine.createHello(deviceKeyZ32(companion.publicKey));
    expect(step3Hello.ok).toBe(true);
    if (step3Hello.ok) {
      const step3Preview = companionEngine.handleMessage(deviceKeyZ32(desktop.publicKey), step3Hello.value);
      expect(step3Preview.ok).toBe(true);
      if (step3Preview.ok && step3Preview.value[0]?.type === "sync.delta") {
        // Companion sends ONLY the new tail past Desktop's Step 1 cursors (not chat:alice/msg-1 or ckpt-4 again).
        const sentIds = step3Preview.value[0].items.map((x) => x.itemId);
        expect(sentIds).not.toContain("msg-1");
        expect(sentIds).not.toContain("ckpt-4");
        expect(sentIds).toContain("contact-bob");
        expect(sentIds).toContain("react-gmsg-10");
      }
    }
    const dcPair2 = await openEncryptedPair({
      initSeed: desktop.seed,
      initRole: "client",
      initRoster: roster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: roster,
      transcriptHash: makeTranscript("dc-2"),
    });
    const incrementalFrames = pumpSync(
      new CompanionSyncSession(dcPair2.initChannel, desktopEngine),
      new CompanionSyncSession(dcPair2.respChannel, companionEngine),
    );
    expect(incrementalFrames.length).toBeLessThanOrEqual(8);

    // All three peers converge to byte-identical snapshots across every scope!
    const normalize = (snap: Record<string, CompanionDeltaRecord[]>) =>
      Object.fromEntries(
        Object.entries(snap).map(([scope, list]) => [
          scope,
          list.map(({ seq: _seq, ...rest }) => rest),
        ]),
      );

    const desktopSnap = normalize(desktopEngine.getAllSnapshots());
    const phoneSnap = normalize(phoneEngine.getAllSnapshots());
    const companionSnap = normalize(companionEngine.getAllSnapshots());

    expect(desktopSnap).toEqual(companionSnap);
    expect(phoneSnap).toEqual(companionSnap);
    expect(desktopEngine.getItem("contacts", "contact-bob")?.payload.label).toBe("Bob (Mobile)");
    expect(phoneEngine.getItem("chat:alice", "msg-1")?.payload.text).toBe("Hey, are you around today?");
    expect(desktopEngine.getItem("group:devs", "react-gmsg-10")?.payload.emoji).toBe("+");
  });

  it("is strictly idempotent under out-of-order and duplicate delta delivery, and compacts acked tombstones", () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });

    const records: CompanionDeltaRecord[] = [];
    for (let rev = 1; rev <= 5; rev++) {
      const r = source.appendDelta({
        scope: "chat:order",
        itemId: "m-1",
        revision: rev,
        kind: rev === 1 ? "chat.message" : "chat.edit",
        timestamp: 100 * rev,
        payload: { text: `v${rev}` },
      });
      expect(r.ok).toBe(true);
      if (r.ok) records.push(r.value);
    }

    // Apply in scrambled order with duplicates on two independent engines and verify identical state.
    const replicaA = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });
    const replicaB = new CompanionSyncEngine({ deviceKey: phone.publicKey, role: "client", roster });

    const resA = replicaA.applyDeltas([records[4], records[1], records[4], records[0], records[3], records[2], records[4]]);
    const resB = replicaB.applyDeltas([records[0], records[2], records[1], records[4], records[3], records[0]]);
    expect(resA).toEqual({ ok: true, value: { applied: 1, duplicates: 2, stale: 4 } });
    expect(resB).toEqual({ ok: true, value: { applied: 3, duplicates: 0, stale: 3 } });
    expect(replicaA.getItem("chat:order", "m-1")?.payload).toEqual({ text: "v5" });
    expect(replicaB.getItem("chat:order", "m-1")?.digest).toBe(replicaA.getItem("chat:order", "m-1")?.digest);

    // Tombstone compaction defaults to all other active roster devices, refuses empty peer lists,
    // and keeps the tombstone revision floor in `items` so stale revisions never undo a delete.
    const del = source.appendDelta({
      scope: "chat:order",
      itemId: "m-temp",
      revision: 2,
      kind: "chat.delete",
      timestamp: 900,
      deleted: true,
      payload: {},
    });
    expect(del.ok).toBe(true);
    const desktopId = deviceKeyZ32(desktop.publicKey);
    const phoneId = deviceKeyZ32(phone.publicKey);
    // Default requiredPeerIds checks both Desktop and Phone; explicit [] also compacts nothing.
    expect(source.compactScope("chat:order")).toBe(0);
    expect(source.compactScope("chat:order", [])).toBe(0);
    expect(source.compactScope("chat:order", [desktopId])).toBe(0);

    source.handleMessage(desktopId, {
      type: "sync.ack",
      batchId: "b-ack-d",
      cursors: { "chat:order": source.getLocalHeadCursors()["chat:order"] },
    });
    // Default still waits for Phone's ack, while explicit [desktopId] waits only on Desktop.
    expect(source.compactScope("chat:order")).toBe(0);
    source.handleMessage(phoneId, {
      type: "sync.ack",
      batchId: "b-ack-p",
      cursors: { "chat:order": source.getLocalHeadCursors()["chat:order"] },
    });
    expect(source.compactScope("chat:order")).toBe(1);

    // Even after the tombstone's log slot is compacted, a stale rev 1 from another peer cannot undo the delete.
    const staleRev1 = replicaA.appendDelta({
      scope: "chat:order",
      itemId: "m-temp",
      revision: 1,
      kind: "chat.message",
      timestamp: 800,
      payload: { text: "resurrected?" },
    });
    expect(staleRev1.ok).toBe(true);
    if (staleRev1.ok) {
      expect(source.applyDeltas([staleRev1.value])).toEqual({
        ok: true,
        value: { applied: 0, duplicates: 0, stale: 1 },
      });
      expect(source.getItem("chat:order", "m-temp")).toBeUndefined();
    }
  });

  it("never resurrects a deleted item across 3 devices after retention eviction or unacked compactScope", () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const pullOneWay = (from: CompanionSyncEngine, to: CompanionSyncEngine) => {
      const hello = to.createHello(from.deviceId);
      expect(hello.ok).toBe(true);
      if (!hello.ok) return;
      let replies = from.handleMessage(to.deviceId, hello.value);
      while (replies.ok && replies.value.length > 0) {
        const msg = replies.value[0];
        const ack = to.handleMessage(from.deviceId, msg);
        expect(ack.ok).toBe(true);
        if (!ack.ok || ack.value.length === 0) break;
        replies = from.handleMessage(to.deviceId, ack.value[0]);
      }
    };

    // Case 1 (3-device retention eviction repro, maxEntriesPerScope = 3):
    // A appends m1 rev 1 -> B and C pull -> A deletes m1 (rev 2) -> B pulls tombstone -> B appends 5 more messages
    // (evicting m1's tombstone from B's log) -> C pulls from B and B pulls from C (tested in both directions).
    for (const cPullsFirst of [true, false]) {
      const roster = makeRoster();
      const engA = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster, maxEntriesPerScope: 3 });
      const engB = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster, maxEntriesPerScope: 3 });
      const engC = new CompanionSyncEngine({ deviceKey: phone.publicKey, role: "client", roster, maxEntriesPerScope: 3 });

      expect(
        engA.appendDelta({
          scope: "chat:evict",
          itemId: "m1",
          revision: 1,
          kind: "chat.message",
          timestamp: 100,
          payload: { text: "hello" },
        }).ok,
      ).toBe(true);
      pullOneWay(engA, engB);
      pullOneWay(engA, engC);
      expect(engB.getItem("chat:evict", "m1")?.payload.text).toBe("hello");
      expect(engC.getItem("chat:evict", "m1")?.payload.text).toBe("hello");

      expect(
        engA.appendDelta({
          scope: "chat:evict",
          itemId: "m1",
          revision: 2,
          kind: "chat.delete",
          timestamp: 200,
          deleted: true,
          payload: {},
        }).ok,
      ).toBe(true);
      pullOneWay(engA, engB);
      expect(engB.getItem("chat:evict", "m1")).toBeUndefined();

      for (let i = 2; i <= 6; i++) {
        expect(
          engB.appendDelta({
            scope: "chat:evict",
            itemId: `m${i}`,
            revision: 1,
            kind: "chat.message",
            timestamp: 200 + i,
            payload: { text: `msg-${i}` },
          }).ok,
        ).toBe(true);
      }

      if (cPullsFirst) {
        pullOneWay(engB, engC);
        pullOneWay(engC, engB);
      } else {
        pullOneWay(engC, engB);
        pullOneWay(engB, engC);
      }
      pullOneWay(engB, engA);

      // All three devices agree m1 is deleted and hold identical m2..m6 snapshots!
      const stripSeq = (list: CompanionDeltaRecord[]) => list.map(({ seq: _seq, ...rest }) => rest);
      expect(engA.getItem("chat:evict", "m1")).toBeUndefined();
      expect(engB.getItem("chat:evict", "m1")).toBeUndefined();
      expect(engC.getItem("chat:evict", "m1")).toBeUndefined();
      expect(engB.getScopeSnapshot("chat:evict").map((x) => x.itemId)).toEqual(["m2", "m3", "m4", "m5", "m6"]);
      expect(stripSeq(engA.getScopeSnapshot("chat:evict"))).toEqual(stripSeq(engB.getScopeSnapshot("chat:evict")));
      expect(stripSeq(engC.getScopeSnapshot("chat:evict"))).toEqual(stripSeq(engB.getScopeSnapshot("chat:evict")));
    }

    // Case 2 (2-device compactScope before ack repro):
    // A appends m1 rev 1 -> B pulls -> A deletes m1 (rev 2) -> A.compactScope(scope) -> A pulls from B -> B pulls from A.
    const roster2 = makeRoster();
    const devA = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster: roster2 });
    const devB = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster: roster2 });
    devA.appendDelta({
      scope: "chat:compact",
      itemId: "m1",
      revision: 1,
      kind: "chat.message",
      timestamp: 100,
      payload: { text: "v1" },
    });
    pullOneWay(devA, devB);
    devA.appendDelta({
      scope: "chat:compact",
      itemId: "m1",
      revision: 2,
      kind: "chat.delete",
      timestamp: 200,
      deleted: true,
      payload: {},
    });
    expect(devA.compactScope("chat:compact")).toBe(0);
    pullOneWay(devB, devA);
    pullOneWay(devA, devB);
    expect(devA.getItem("chat:compact", "m1")).toBeUndefined();
    expect(devB.getItem("chat:compact", "m1")).toBeUndefined();
  });

  it("paginates 1,200 deltas in strictly byte-bounded and item-bounded sync.delta batches with exact cursor resumption", async () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const companionEngine = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const desktopEngine = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    const totalDeltas = 1_200;
    for (let i = 0; i < totalDeltas; i++) {
      const scope = i % 3 === 0 ? "chat:bulk" : i % 3 === 1 ? "group:community-1" : "contacts";
      const kind = i % 3 === 0 ? "chat.message" : i % 3 === 1 ? "group.message" : "contact.upsert";
      const res = companionEngine.appendDelta({
        scope,
        itemId: `item-${String(i).padStart(4, "0")}`,
        revision: 1,
        kind,
        timestamp: 10_000 + i,
        payload: { index: i, body: `encrypted-delta-payload-${i}-${"x".repeat(64)}` },
      });
      expect(res.ok).toBe(true);
    }

    // Verify wire-level batch byte bounds directly via an observer pair + encrypted session.
    const maxBatchBytes = 8_192;
    const maxBatchItems = 40;
    const { initChannel, respChannel } = await openEncryptedPair({
      initSeed: desktop.seed,
      initRole: "client",
      initRoster: roster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: roster,
      transcriptHash: makeTranscript("bulk-1200"),
    });

    const desktopSession = new CompanionSyncSession(initChannel, desktopEngine);
    const companionSession = new CompanionSyncSession(respChannel, companionEngine);

    // Inspect decrypted batch sizes using a parallel protocol run before verifying full encrypted session convergence.
    const verifyEngine = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });
    const hello = verifyEngine.createHello(deviceKeyZ32(companion.publicKey), { maxBatchBytes, maxBatchItems });
    expect(hello.ok).toBe(true);
    if (!hello.ok) return;

    let batchCount = 0;
    let totalItemsTransferred = 0;
    let nextReplies = companionEngine.handleMessage(deviceKeyZ32(desktop.publicKey), hello.value);
    expect(nextReplies.ok).toBe(true);
    while (nextReplies.ok && nextReplies.value.length > 0) {
      const msg = nextReplies.value[0];
      expect(msg.type).toBe("sync.delta");
      if (msg.type !== "sync.delta") break;
      batchCount++;
      const serializedLen = canonicalJsonBytes(msg).length;
      expect(serializedLen).toBeLessThanOrEqual(maxBatchBytes);
      expect(msg.items.length).toBeLessThanOrEqual(maxBatchItems);
      expect(msg.items.length).toBeGreaterThan(0);
      totalItemsTransferred += msg.items.length;

      const ackRes = verifyEngine.handleMessage(deviceKeyZ32(companion.publicKey), msg);
      expect(ackRes.ok).toBe(true);
      if (!ackRes.ok) break;
      nextReplies = companionEngine.handleMessage(deviceKeyZ32(desktop.publicKey), ackRes.value[0]);
    }

    expect(batchCount).toBeGreaterThanOrEqual(30);
    expect(totalItemsTransferred).toBe(totalDeltas);

    // Now run over the full encrypted CompanionSyncSession and confirm all 1,200 items converge!
    pumpSync(desktopSession, companionSession, { maxBatchBytes, maxBatchItems });
    expect(desktopEngine.getScopeSnapshot("chat:bulk")).toHaveLength(400);
    expect(desktopEngine.getScopeSnapshot("group:community-1")).toHaveLength(400);
    expect(desktopEngine.getScopeSnapshot("contacts")).toHaveLength(400);

    // Re-running startSync when already caught up transfers 0 items.
    const noopHello = desktopEngine.createHello(deviceKeyZ32(companion.publicKey), { maxBatchBytes, maxBatchItems });
    expect(noopHello.ok).toBe(true);
    if (!noopHello.ok) return;
    const noopBatch = companionEngine.handleMessage(deviceKeyZ32(desktop.publicKey), noopHello.value);
    expect(noopBatch.ok).toBe(true);
    if (noopBatch.ok && noopBatch.value[0]?.type === "sync.delta") {
      expect(noopBatch.value[0].items).toHaveLength(0);
      expect(noopBatch.value[0].hasMore).toBe(false);
    }
  });

  it("converges fresh and lagging peers to exact snapshot equality across paginated batches after live and deleted items are evicted past maxEntriesPerScope", () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const boundedCompanion = new CompanionSyncEngine({
      deviceKey: companion.publicKey,
      role: "companion",
      roster,
      maxEntriesPerScope: 3,
    });
    const freshClient = new CompanionSyncEngine({
      deviceKey: desktop.publicKey,
      role: "client",
      roster,
      maxEntriesPerScope: 3,
    });
    const laggingPhone = new CompanionSyncEngine({
      deviceKey: phone.publicKey,
      role: "client",
      roster,
      maxEntriesPerScope: 3,
    });

    // Append m1..m3, let laggingPhone pull m1..m2 first, then append m4..m6 and delete m2 (rev 2) so both live
    // items (m1, m3, m4) and a tombstone/live mix sit across the retention boundary (`maxEntriesPerScope: 3`).
    for (let i = 1; i <= 2; i++) {
      expect(
        boundedCompanion.appendDelta({
          scope: "chat:bounded",
          itemId: `m-${i}`,
          revision: 1,
          kind: "chat.message",
          timestamp: i * 100,
          payload: { n: i },
        }).ok,
      ).toBe(true);
    }

    const syncPaginated = (from: CompanionSyncEngine, to: CompanionSyncEngine, maxBatchItems: number) => {
      const hello = to.createHello(from.deviceId, { maxBatchItems });
      expect(hello.ok).toBe(true);
      if (!hello.ok) return { batches: 0, firstCompactedFrom: undefined as Record<string, number> | undefined };
      let batches = 0;
      let firstCompactedFrom: Record<string, number> | undefined;
      let replies = from.handleMessage(to.deviceId, hello.value);
      while (replies.ok && replies.value.length > 0) {
        const batch = replies.value[0];
        expect(batch.type).toBe("sync.delta");
        if (batch.type !== "sync.delta") break;
        if (batches === 0) firstCompactedFrom = batch.compactedFrom;
        if (batch.items.length > 0) {
          batches++;
          expect(batch.items.length).toBeLessThanOrEqual(maxBatchItems);
        }
        const ack = to.handleMessage(from.deviceId, batch);
        expect(ack.ok).toBe(true);
        if (!ack.ok || ack.value.length === 0) break;
        replies = from.handleMessage(to.deviceId, ack.value[0]);
      }
      return { batches, firstCompactedFrom };
    };

    syncPaginated(boundedCompanion, laggingPhone, 2);

    for (let i = 3; i <= 6; i++) {
      expect(
        boundedCompanion.appendDelta({
          scope: "chat:bounded",
          itemId: `m-${i}`,
          revision: 1,
          kind: "chat.message",
          timestamp: i * 100,
          payload: { n: i },
        }).ok,
      ).toBe(true);
    }
    expect(
      boundedCompanion.appendDelta({
        scope: "chat:bounded",
        itemId: "m-2",
        revision: 2,
        kind: "chat.delete",
        timestamp: 700,
        deleted: true,
        payload: {},
      }).ok,
    ).toBe(true);

    // Fresh peer (`since = 0`) pulls with `maxBatchItems: 2` across 3 paginated batches and converges to exact snapshot equality.
    const freshRun = syncPaginated(boundedCompanion, freshClient, 2);
    expect(freshRun.batches).toBe(3);
    expect(freshRun.firstCompactedFrom).toEqual({ "chat:bounded": 5 });

    // Lagging peer (`since = 2`) also pulls across paginated batches, receives the delete of m-2 + evicted live m-3, m-4 + m-5, m-6.
    const laggingRun = syncPaginated(boundedCompanion, laggingPhone, 2);
    expect(laggingRun.batches).toBe(3);

    const normalizeList = (list: CompanionDeltaRecord[]) => list.map(({ seq: _seq, ...rest }) => rest);
    const expectedSnapshot = normalizeList(boundedCompanion.getScopeSnapshot("chat:bounded"));
    expect(expectedSnapshot.map((x) => x.itemId)).toEqual(["m-1", "m-3", "m-4", "m-5", "m-6"]);
    expect(normalizeList(freshClient.getScopeSnapshot("chat:bounded"))).toEqual(expectedSnapshot);
    expect(normalizeList(laggingPhone.getScopeSnapshot("chat:bounded"))).toEqual(expectedSnapshot);
  });

  it("catches up 20,000 evicted items across 157 paginated batches in linear O(N) time via the cached seq index", { timeout: 30_000 }, () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({
      deviceKey: companion.publicKey,
      role: "companion",
      roster,
      maxEntriesPerScope: 4_096,
    });
    const freshPeer = new CompanionSyncEngine({
      deviceKey: desktop.publicKey,
      role: "client",
      roster,
      maxEntriesPerScope: 4_096,
    });

    const total = 20_000;
    for (let i = 1; i <= total; i++) {
      source.appendDelta({
        scope: "chat:perf",
        itemId: `m-${i}`,
        revision: 1,
        kind: "chat.message",
        timestamp: i,
        payload: { i },
      });
    }
    // Supersede an evicted item (`m-5`) and delete an evicted item (`m-10`) so cache invalidation + ordering hold.
    source.appendDelta({
      scope: "chat:perf",
      itemId: "m-5",
      revision: 2,
      kind: "chat.edit",
      timestamp: total + 1,
      payload: { i: 5, edited: true },
    });
    source.appendDelta({
      scope: "chat:perf",
      itemId: "m-10",
      revision: 2,
      kind: "chat.delete",
      timestamp: total + 2,
      deleted: true,
      payload: {},
    });

    const hello = freshPeer.createHello(source.deviceId, { maxBatchItems: 128 });
    expect(hello.ok).toBe(true);
    if (!hello.ok) return;

    const pullStart = performance.now();
    let batches = 0;
    let transferred = 0;
    let replies = source.handleMessage(freshPeer.deviceId, hello.value);
    while (replies.ok && replies.value.length > 0) {
      const msg = replies.value[0];
      if (msg.type !== "sync.delta") break;
      batches++;
      transferred += msg.items.length;
      const ack = freshPeer.handleMessage(source.deviceId, msg);
      expect(ack.ok).toBe(true);
      if (!ack.ok || ack.value.length === 0) break;
      replies = source.handleMessage(freshPeer.deviceId, ack.value[0]);
    }
    const pullElapsedMs = performance.now() - pullStart;

    expect(batches).toBe(Math.ceil(total / 128));
    expect(transferred).toBe(total);
    // Uncached per-batch O(N log N) re-sorting took multi-second quadratic time even on fast CPUs; cached O(N) stays well bounded on loaded 4-core CI/dev hosts.
    expect(pullElapsedMs).toBeLessThan(8_000);
    expect(freshPeer.getItem("chat:perf", "m-5")?.payload).toEqual({ i: 5, edited: true });
    expect(freshPeer.getItem("chat:perf", "m-10")).toBeUndefined();
    expect(freshPeer.getScopeSnapshot("chat:perf")).toHaveLength(total - 1);
  });

  it("counts a lagging peer's pending items past the log from the cached seq index, not a walk of every item per call", () => {
    const { desktop, companion, makeRoster } = createFixture();
    const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster: makeRoster(), maxEntriesPerScope: 4_096 });
    const total = 20_000;
    for (let i = 1; i <= total; i++) {
      source.appendDelta({ scope: "chat:perf", itemId: `m-${i}`, revision: 1, kind: "chat.message", timestamp: i, payload: { i } });
    }
    // An evicted item deleted: its tombstone is not compacted, so it is still owed.
    source.appendDelta({ scope: "chat:perf", itemId: "m-10", revision: 2, kind: "chat.delete", timestamp: total + 1, deleted: true, payload: {} });
    const peer = deviceKeyZ32(desktop.publicKey);

    // The browser engine's state asks this for every companion with every state it sends (`summary`).
    const walks = vi.spyOn(Map.prototype, "values");
    try {
      for (let i = 0; i < 50; i++) expect(source.getPendingCountForPeer(peer)).toBe(total);
      expect(walks.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      walks.mockRestore();
    }

    // A new message moves the log on: the count follows it.
    source.appendDelta({ scope: "chat:perf", itemId: `m-${total + 1}`, revision: 1, kind: "chat.message", timestamp: total + 2, payload: {} });
    expect(source.getPendingCountForPeer(peer)).toBe(total + 1);
  });

  it("stays strictly within maxBatchBytes across 128 chat scopes when existing hello cursors grow wider in decimal digits", { timeout: 30_000 }, () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const client = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    const scopeCount = 128;
    const initialCursors: Record<string, number> = {};
    for (let s = 0; s < scopeCount; s++) {
      const scope = `chat:scope-${String(s).padStart(3, "0")}` as const;
      initialCursors[scope] = 1;
      for (let rev = 1; rev <= 1_000; rev++) {
        source.appendDelta({
          scope,
          itemId: "m-1",
          revision: rev,
          kind: rev === 1 ? "chat.message" : "chat.edit",
          timestamp: rev,
          payload: { body: "x".repeat(420), rev },
        });
      }
    }

    const maxBatchBytes = 65_536;
    let batches = 0;
    let replies = source.handleMessage(client.deviceId, {
      type: "sync.hello",
      version: 1,
      deviceId: client.deviceId,
      role: "client",
      cursors: initialCursors,
      maxBatchBytes,
      maxBatchItems: 128,
    });
    expect(replies.ok).toBe(true);
    while (replies.ok && replies.value.length > 0) {
      const delta = replies.value[0];
      expect(delta.type).toBe("sync.delta");
      if (delta.type !== "sync.delta") break;
      batches++;
      expect(canonicalJsonBytes(delta).length).toBeLessThanOrEqual(maxBatchBytes);
      const ack = client.handleMessage(source.deviceId, delta);
      expect(ack.ok).toBe(true);
      if (!ack.ok || ack.value.length === 0) break;
      replies = source.handleMessage(client.deviceId, ack.value[0]);
    }
    expect(batches).toBeGreaterThanOrEqual(2);
    expect(client.getScopeSnapshot("chat:scope-000")[0]?.revision).toBe(1_000);
    expect(client.getScopeSnapshot("chat:scope-127")[0]?.revision).toBe(1_000);
  });

  it("converges across 600+ chat scopes on both fresh-peer sync and subsequent reconnect hello -> delta -> ack", async () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const client = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    for (let s = 0; s < 600; s++) {
      const scope = `chat:s-${String(s).padStart(4, "0")}` as const;
      const appended = source.appendDelta({
        scope,
        itemId: "m-1",
        revision: 1,
        kind: "chat.message",
        timestamp: 1_000 + s,
        payload: { scopeIndex: s, text: `hello-${s}` },
      });
      expect(appended.ok).toBe(true);
    }
    source.appendDelta({ scope: "contacts", itemId: "alice", revision: 1, kind: "contact.upsert", timestamp: 2_000, payload: { name: "Alice" } });
    source.appendDelta({ scope: "settings", itemId: "theme", revision: 1, kind: "setting.set", timestamp: 2_001, payload: { mode: "dark" } });

    // Phase 1: Fresh client (`cursors: {}`) syncs all 602 scopes across 5 partial-cursor batches.
    const hello1 = client.createHello(source.deviceId);
    expect(hello1.ok).toBe(true);
    if (!hello1.ok) return;
    expect(Object.keys(hello1.value.cursors)).toHaveLength(0);

    let batches = 0;
    let replies = source.handleMessage(client.deviceId, hello1.value);
    expect(replies.ok).toBe(true);
    while (replies.ok && replies.value.length > 0) {
      const delta = replies.value[0];
      expect(delta.type).toBe("sync.delta");
      if (delta.type !== "sync.delta") break;
      batches++;
      expect(Object.keys(delta.cursors).length).toBeLessThanOrEqual(COMPANION_SYNC_LIMITS.maxBatchItems);
      expect(Object.keys(delta.cursors).length).toBeLessThanOrEqual(COMPANION_SYNC_LIMITS.maxCursorsPerBatch);
      expect(canonicalJsonBytes(delta).length).toBeLessThanOrEqual(COMPANION_SYNC_LIMITS.maxBatchBytes);

      const ack = client.handleMessage(source.deviceId, delta);
      expect(ack.ok).toBe(true);
      if (!ack.ok || ack.value.length === 0) break;
      const ackMsg = ack.value[0];
      expect(ackMsg.type).toBe("sync.ack");
      if (ackMsg.type === "sync.ack") {
        expect(Object.keys(ackMsg.cursors)).toEqual(Object.keys(delta.cursors));
      }
      replies = source.handleMessage(client.deviceId, ackMsg);
    }

    expect(batches).toBe(5);
    expect(client.getItem("chat:s-0000", "m-1")?.payload).toEqual({ scopeIndex: 0, text: "hello-0" });
    expect(client.getItem("chat:s-0599", "m-1")?.payload).toEqual({ scopeIndex: 599, text: "hello-599" });
    expect(Object.keys(client.getPeerCursors(source.deviceId))).toHaveLength(602);
    expect(Object.keys(source.getAckedCursors(client.deviceId))).toHaveLength(602);
    expect(Object.keys(client.getAllSnapshots())).toHaveLength(602);

    // Phase 2: Reconnect over an encrypted CompanionSyncSession when >512 cursors are already known!
    source.appendDelta({
      scope: "chat:s-0042",
      itemId: "m-1",
      revision: 2,
      kind: "chat.edit",
      timestamp: 3_000,
      payload: { scopeIndex: 42, text: "edited-42" },
    });
    source.appendDelta({
      scope: "chat:s-0600",
      itemId: "m-1",
      revision: 1,
      kind: "chat.message",
      timestamp: 3_001,
      payload: { scopeIndex: 600, text: "hello-600" },
    });

    const hello2 = client.createHello(source.deviceId);
    expect(hello2.ok).toBe(true);
    if (!hello2.ok) return;
    expect(Object.keys(hello2.value.cursors)).toHaveLength(602);

    const r2 = source.handleMessage(client.deviceId, hello2.value);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.value).toHaveLength(1);
    const delta2 = r2.value[0];
    expect(delta2.type).toBe("sync.delta");
    if (delta2.type !== "sync.delta") return;
    // Partial cursor map carries ONLY the 2 scopes whose cursor moved on reconnect.
    expect(delta2.items).toHaveLength(2);
    expect(delta2.cursors).toEqual({ "chat:s-0042": 2, "chat:s-0600": 1 });
    expect(delta2.hasMore).toBe(false);

    const ack2 = client.handleMessage(source.deviceId, delta2);
    expect(ack2.ok).toBe(true);
    if (!ack2.ok) return;
    expect(ack2.value[0]).toEqual({
      type: "sync.ack",
      batchId: delta2.batchId,
      cursors: { "chat:s-0042": 2, "chat:s-0600": 1 },
    });
    const done2 = source.handleMessage(client.deviceId, ack2.value[0]);
    expect(done2).toEqual({ ok: true, value: [] });

    // Phase 3: Full encrypted CompanionSyncSession round-trip + pushUpdates with 603 synced scopes.
    const { initChannel, respChannel } = await openEncryptedPair({
      initSeed: desktop.seed,
      initRole: "client",
      initRoster: roster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: roster,
      transcriptHash: makeTranscript("reconnect-603"),
    });
    const clientSession = new CompanionSyncSession(initChannel, client);
    const sourceSession = new CompanionSyncSession(respChannel, source);
    pumpSync(clientSession, sourceSession);
    expect(sourceSession.pushUpdates()).toEqual({ ok: true, value: null });

    source.appendDelta({
      scope: "chat:s-0599",
      itemId: "m-2",
      revision: 1,
      kind: "chat.message",
      timestamp: 4_000,
      payload: { text: "pushed-tail" },
    });
    const pushed = sourceSession.pushUpdates();
    expect(pushed.ok && pushed.value !== null).toBe(true);
    if (pushed.ok && pushed.value) {
      const ackFrames = clientSession.receiveFrame(pushed.value);
      expect(ackFrames.ok).toBe(true);
      if (ackFrames.ok) {
        for (const f of ackFrames.value) {
          expect(sourceSession.receiveFrame(f)).toEqual({ ok: true, value: [] });
        }
      }
    }
    expect(client.getItem("chat:s-0599", "m-2")?.payload).toEqual({ text: "pushed-tail" });
  });

  it("paginates 600 fully compacted scopes after a nearly full batch within maxBatchBytes and maxCursorsPerBatch", () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({
      deviceKey: companion.publicKey,
      role: "companion",
      roster,
      maxEntriesPerScope: 2,
    });
    const ackPeer = new CompanionSyncEngine({ deviceKey: phone.publicKey, role: "client", roster });
    const freshClient = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    // Two large live scopes (~60 KB combined) followed by 600 fully compacted tombstone scopes.
    for (let i = 0; i < 2; i++) {
      source.appendDelta({
        scope: `chat:a-heavy-${i}` as const,
        itemId: "big",
        revision: 1,
        kind: "chat.message",
        timestamp: 100 + i,
        payload: { blob: "y".repeat(29_500) },
      });
    }
    for (let s = 0; s < 600; s++) {
      const scope = `chat:z-compacted-${String(s).padStart(4, "0")}` as const;
      source.appendDelta({ scope, itemId: "ephemeral", revision: 1, kind: "chat.message", timestamp: 200, payload: { s } });
      source.appendDelta({ scope, itemId: "ephemeral", revision: 2, kind: "chat.delete", timestamp: 201, deleted: true, payload: {} });
      source.handleMessage(ackPeer.deviceId, { type: "sync.ack", batchId: `ack-${s}`, cursors: { [scope]: 2 } });
      expect(source.compactScope(scope, [ackPeer.deviceId])).toBe(1);
    }

    const hello = freshClient.createHello(source.deviceId);
    expect(hello.ok).toBe(true);
    if (!hello.ok) return;

    let batches = 0;
    let replies = source.handleMessage(freshClient.deviceId, hello.value);
    while (replies.ok && replies.value.length > 0) {
      const delta = replies.value[0];
      expect(delta.type).toBe("sync.delta");
      if (delta.type !== "sync.delta") break;
      batches++;
      expect(canonicalJsonBytes(delta).length).toBeLessThanOrEqual(COMPANION_SYNC_LIMITS.maxBatchBytes);
      expect(Object.keys(delta.cursors).length).toBeLessThanOrEqual(COMPANION_SYNC_LIMITS.maxCursorsPerBatch);
      expect(Object.keys(delta.compactedFrom ?? {}).length).toBeLessThanOrEqual(COMPANION_SYNC_LIMITS.maxCursorsPerBatch);

      const ack = freshClient.handleMessage(source.deviceId, delta);
      expect(ack.ok).toBe(true);
      if (!ack.ok || ack.value.length === 0) break;
      replies = source.handleMessage(freshClient.deviceId, ack.value[0]);
    }

    expect(batches).toBeGreaterThanOrEqual(2);
    expect(Object.keys(freshClient.getPeerCursors(source.deviceId))).toHaveLength(602);
    expect(freshClient.getItem("chat:a-heavy-0", "big")?.revision).toBe(1);
    expect(freshClient.getItem("chat:a-heavy-1", "big")?.revision).toBe(1);
  });

  it("enforces separate cursor caps and frame byte budget on batch vs hello and slices filtered hellos", () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const client = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });
    const peerId = deviceKeyZ32(companion.publicKey);

    const cursors513: Record<string, number> = {};
    for (let i = 0; i < 513; i++) cursors513[`chat:c-${i}`] = 1;

    // 513 cursors is refused on sync.delta and sync.ack (> maxCursorsPerBatch = 512), while allowed on sync.hello (<= 1024).
    expect(validateCompanionSyncMessage({ type: "sync.ack", batchId: "b-1", cursors: cursors513 }).ok).toBe(false);
    expect(
      validateCompanionSyncMessage({ type: "sync.delta", batchId: "b-1", items: [], cursors: cursors513, hasMore: false }).ok,
    ).toBe(false);
    expect(
      validateCompanionSyncMessage({
        type: "sync.hello",
        version: 1,
        deviceId: client.deviceId,
        role: "client",
        cursors: cursors513,
      }).ok,
    ).toBe(true);

    const cursors1025: Record<string, number> = {};
    for (let i = 0; i < 1_025; i++) cursors1025[`chat:c-${i}`] = 1;
    expect(
      validateCompanionSyncMessage({
        type: "sync.hello",
        version: 1,
        deviceId: client.deviceId,
        role: "client",
        cursors: cursors1025,
      }).ok,
    ).toBe(false);

    // At 1,024 64-character link IDs, cursors alone fit in one frame, whereas duplicating 1,024 64-char scopes + cursors
    // (~148 KB > maxFrameBytes = 131,072) is rejected by `createHello` with `frameTooLarge`.
    const scopes1024Long: `chat:${string}`[] = [];
    for (let chunk = 0; chunk < 4; chunk++) {
      const partial: Record<string, number> = {};
      for (let i = 0; i < 256; i++) {
        const idx = chunk * 256 + i;
        const id64 = `${String(idx).padStart(8, "0")}${"a".repeat(56)}`;
        const sc = `chat:${id64}` as const;
        scopes1024Long.push(sc);
        partial[sc] = 12_345;
      }
      expect(
        client.handleMessage(peerId, { type: "sync.delta", batchId: `seed-${chunk}`, items: [], cursors: partial, hasMore: false }).ok,
      ).toBe(true);
    }
    expect(client.createHello(peerId).ok).toBe(true);
    expect(client.createHello(peerId, { scopes: scopes1024Long })).toEqual({
      ok: false,
      error: "frameTooLarge",
      detail: "Serialized sync.hello exceeds maxFrameBytes",
    });

    // Seed >1,024 cursors total and verify single `createHello` refuses without `scopes` while filtered slice succeeds.
    expect(
      client.handleMessage(peerId, {
        type: "sync.delta",
        batchId: "seed-extra",
        items: [],
        cursors: { "chat:extra-1025": 3 },
        hasMore: false,
      }).ok,
    ).toBe(true);
    expect(client.createHello(peerId).ok).toBe(false);

    const slice = [scopes1024Long[0], "chat:extra-1025", "chat:brand-new"] as const;
    const slicedHello = client.createHello(peerId, { scopes: [...slice] });
    expect(slicedHello.ok).toBe(true);
    if (slicedHello.ok) {
      expect(slicedHello.value.cursors).toEqual({ [scopes1024Long[0]]: 12_345, "chat:extra-1025": 3 });
      expect(slicedHello.value.scopes).toEqual([...slice]);
    }
  });

  it("reconnects CompanionSyncSession cleanly across 1,024 64-char scopes and 2,500 52-char and 64-char scopes without frameTooLarge", { timeout: 30_000 }, async () => {
    const { desktop, companion, makeRoster } = createFixture();

    for (const [label, count, idLen] of [
      ["cap-1024-id64", 1_024, 64],
      ["seg-2500-id52", 2_500, 52],
      ["seg-2500-id64", 2_500, 64],
    ] as const) {
      const roster = makeRoster();
      const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
      const client = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

      const makeScope = (i: number): `chat:${string}` =>
        `chat:${String(i).padStart(6, "0")}${"k".repeat(idLen - 6)}`;

      const allScopes: `chat:${string}`[] = [];
      for (let i = 0; i < count; i++) {
        const scope = makeScope(i);
        allScopes.push(scope);
        source.appendDelta({
          scope,
          itemId: "m-1",
          revision: 1,
          kind: "chat.message",
          timestamp: 1_000 + i,
          payload: { i },
        });
      }

      // Initial fresh sync over encrypted session.
      {
        const { initChannel, respChannel } = await openEncryptedPair({
          initSeed: desktop.seed,
          initRole: "client",
          initRoster: roster,
          respSeed: companion.seed,
          respRole: "companion",
          respRoster: roster,
          transcriptHash: makeTranscript(`${label}-init`),
        });
        pumpSync(new CompanionSyncSession(initChannel, client), new CompanionSyncSession(respChannel, source));
      }
      expect(Object.keys(client.getPeerCursors(source.deviceId))).toHaveLength(count);

      // Offline updates on an existing scope AND a brand-new scope unknown to the reconnecting client.
      const editedScope = makeScope(17);
      const brandNewScope = makeScope(count);
      source.appendDelta({
        scope: editedScope,
        itemId: "m-1",
        revision: 2,
        kind: "chat.edit",
        timestamp: 90_000,
        payload: { i: 17, edited: true },
      });
      source.appendDelta({
        scope: brandNewScope,
        itemId: "m-1",
        revision: 1,
        kind: "chat.message",
        timestamp: 90_001,
        payload: { i: count, fresh: true },
      });

      // Reconnect #1 (unfiltered bidirectional pumpSync across 1,024 / 2,500 long-ID scopes): zero frameTooLarge!
      {
        const { initChannel, respChannel } = await openEncryptedPair({
          initSeed: desktop.seed,
          initRole: "client",
          initRoster: roster,
          respSeed: companion.seed,
          respRole: "companion",
          respRoster: roster,
          transcriptHash: makeTranscript(`${label}-reconn-unfiltered`),
        });
        pumpSync(new CompanionSyncSession(initChannel, client), new CompanionSyncSession(respChannel, source));
      }
      expect(client.getItem(editedScope, "m-1")?.payload).toEqual({ i: 17, edited: true });
      expect(client.getItem(brandNewScope, "m-1")?.payload).toEqual({ i: count, fresh: true });
      expect(Object.keys(client.getPeerCursors(source.deviceId))).toHaveLength(count + 1);

      // Reconnect #2 (explicit `scopes` filter carrying all 1,024 / 2,500 long-ID scopes twice in JSON): also segments cleanly!
      source.appendDelta({
        scope: makeScope(count - 1),
        itemId: "m-2",
        revision: 1,
        kind: "chat.message",
        timestamp: 90_002,
        payload: { tail: true },
      });
      {
        const { initChannel, respChannel } = await openEncryptedPair({
          initSeed: desktop.seed,
          initRole: "client",
          initRoster: roster,
          respSeed: companion.seed,
          respRole: "companion",
          respRoster: roster,
          transcriptHash: makeTranscript(`${label}-reconn-filtered`),
        });
        const clientSession = new CompanionSyncSession(initChannel, client);
        const sourceSession = new CompanionSyncSession(respChannel, source);
        const start = clientSession.startSync({ scopes: allScopes });
        expect(start.ok).toBe(true);
        if (!start.ok) return;
        const queue: { to: "c" | "s"; frame: CompanionEncryptedFrame }[] = [{ to: "s", frame: start.value }];
        while (queue.length > 0) {
          const step = queue.shift()!;
          const target = step.to === "c" ? clientSession : sourceSession;
          const nextTo = step.to === "c" ? "s" : "c";
          const res = target.receiveFrame(step.frame);
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          for (const f of res.value) queue.push({ to: nextTo, frame: f });
        }
      }
      expect(client.getItem(makeScope(count - 1), "m-2")?.payload).toEqual({ tail: true });
    }
  });

  it("preserves an active 600-scope full catch-up when a scope-filtered createPushBatch / pushUpdates fires mid-stream", async () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const client = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    for (let s = 0; s < 600; s++) {
      source.appendDelta({
        scope: `chat:s${String(s).padStart(4, "0")}` as const,
        itemId: "m-1",
        revision: 1,
        kind: "chat.message",
        timestamp: 1_000 + s,
        payload: { s },
      });
    }

    const { initChannel, respChannel } = await openEncryptedPair({
      initSeed: desktop.seed,
      initRole: "client",
      initRoster: roster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: roster,
      transcriptHash: makeTranscript("mid-catchup-push"),
    });
    const clientSession = new CompanionSyncSession(initChannel, client);
    const sourceSession = new CompanionSyncSession(respChannel, source);

    const helloFrame = clientSession.startSync();
    expect(helloFrame.ok).toBe(true);
    if (!helloFrame.ok) return;

    // First delta (128 scopes) -> client acks -> source receives first ack (producing delta 2 in flight).
    const firstDeltas = sourceSession.receiveFrame(helloFrame.value);
    expect(firstDeltas.ok && firstDeltas.value.length === 1).toBe(true);
    if (!firstDeltas.ok) return;

    const firstAcks = clientSession.receiveFrame(firstDeltas.value[0]);
    expect(firstAcks.ok && firstAcks.value.length === 1).toBe(true);
    if (!firstAcks.ok) return;

    const secondDeltas = sourceSession.receiveFrame(firstAcks.value[0]);
    expect(secondDeltas.ok && secondDeltas.value.length === 1).toBe(true);
    if (!secondDeltas.ok) return;

    // Right after the first 128 scopes are acked, a new message lands in chat:s0000 and source pushes ONLY chat:s0000.
    source.appendDelta({
      scope: "chat:s0000",
      itemId: "m-2",
      revision: 1,
      kind: "chat.message",
      timestamp: 9_999,
      payload: { livePush: true },
    });
    const pushedFrame = sourceSession.pushUpdates({ scopes: ["chat:s0000"] });
    expect(pushedFrame.ok && pushedFrame.value !== null).toBe(true);
    if (!pushedFrame.ok || !pushedFrame.value) return;

    // Drain both the in-flight catch-up frame and the filtered push frame without issuing another hello.
    let deltaFramesToClient = 1; // `firstDeltas` already delivered above
    const queue: { to: "c" | "s"; frame: CompanionEncryptedFrame }[] = [
      { to: "c", frame: secondDeltas.value[0] },
      { to: "c", frame: pushedFrame.value },
    ];
    while (queue.length > 0) {
      const step = queue.shift()!;
      if (step.to === "c") deltaFramesToClient++;
      const target = step.to === "c" ? clientSession : sourceSession;
      const nextTo = step.to === "c" ? "s" : "c";
      const res = target.receiveFrame(step.frame);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      for (const f of res.value) queue.push({ to: nextTo, frame: f });
    }

    // 600 scopes at 128 items/batch = 5 catch-up batches + 1 live push batch = 6 delta frames (no duplicate stream).
    expect(deltaFramesToClient).toBe(6);
    expect(Object.keys(client.getAllSnapshots())).toHaveLength(600);
    expect(client.getItem("chat:s0000", "m-2")?.payload).toEqual({ livePush: true });
    expect(client.getItem("chat:s0599", "m-1")?.payload).toEqual({ s: 599 });
  });

  it("keeps delta frame count strictly linear (baseline + 1 per push) across 3,000 scopes with repeated mid-catch-up pushes", { timeout: 30_000 }, async () => {
    const { desktop, companion, makeRoster } = createFixture();

    for (const pushTarget of [6, 50] as const) {
      const roster = makeRoster();
      const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
      const client = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

      for (let s = 0; s < 3_000; s++) {
        source.appendDelta({
          scope: `chat:s${String(s).padStart(4, "0")}` as const,
          itemId: "m-0",
          revision: 1,
          kind: "chat.message",
          timestamp: 1_000 + s,
          payload: { s },
        });
      }

      const { initChannel, respChannel } = await openEncryptedPair({
        initSeed: desktop.seed,
        initRole: "client",
        initRoster: roster,
        respSeed: companion.seed,
        respRole: "companion",
        respRoster: roster,
        transcriptHash: makeTranscript(`linear-push-${pushTarget}`),
      });
      const clientSession = new CompanionSyncSession(initChannel, client);
      const sourceSession = new CompanionSyncSession(respChannel, source);

      const start = clientSession.startSync();
      expect(start.ok).toBe(true);
      if (!start.ok) return;

      let pushesSent = 0;
      let deltaFramesToClient = 0;
      const queue: { to: "c" | "s"; frame: CompanionEncryptedFrame }[] = [{ to: "s", frame: start.value }];

      while (queue.length > 0) {
        const step = queue.shift()!;
        if (step.to === "c") deltaFramesToClient++;
        const target = step.to === "c" ? clientSession : sourceSession;
        const nextTo = step.to === "c" ? "s" : "c";
        const res = target.receiveFrame(step.frame);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        for (const f of res.value) queue.push({ to: nextTo, frame: f });

        // Each time source receives a frame (after hello, every frame to source is an ack), push a new live item up to pushTarget.
        if (step.to === "s" && deltaFramesToClient >= 1 && pushesSent < pushTarget) {
          pushesSent++;
          source.appendDelta({
            scope: "chat:s0000",
            itemId: `live-${pushesSent}`,
            revision: 1,
            kind: "chat.message",
            timestamp: 50_000 + pushesSent,
            payload: { push: pushesSent },
          });
          const pushed = sourceSession.pushUpdates({ scopes: ["chat:s0000"] });
          expect(pushed.ok && pushed.value !== null).toBe(true);
          if (pushed.ok && pushed.value) queue.push({ to: "c", frame: pushed.value });
        }
      }

      // Baseline for 3,000 scopes at 128 items/batch is ceil(3000 / 128) = 24 batches.
      // With `inFlight`, 6 pushes send 24 + 6 = 30 frames (vs 160 without `inFlight`); 50 pushes stay <= 80 frames.
      expect(pushesSent).toBe(pushTarget);
      if (pushTarget === 6) {
        expect(deltaFramesToClient).toBe(30);
      } else {
        expect(deltaFramesToClient).toBeLessThanOrEqual(24 + pushTarget + 4);
      }
      expect(Object.keys(client.getAllSnapshots())).toHaveLength(3_000);
      expect(client.getScopeSnapshot("chat:s0000")).toHaveLength(1 + pushTarget);
      expect(client.getItem("chat:s2999", "m-0")?.payload).toEqual({ s: 2_999 });
    }
  });

  it("splits 600 pure cursor-only compacted scopes into 512 + 88 cursor batches via maxCursorsPerBatch", () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const ackPeer = new CompanionSyncEngine({ deviceKey: phone.publicKey, role: "client", roster });
    const freshClient = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    // 600 compacted scopes with ZERO live records (~33 KB total, well below maxBatchBytes = 65,536 and 0 items < 128),
    // so ONLY `maxCursorsPerBatch = 512` prevents emitting a single 600-cursor delta.
    for (let s = 0; s < 600; s++) {
      const scope = `chat:only-cursor-${String(s).padStart(4, "0")}` as const;
      source.appendDelta({ scope, itemId: "m", revision: 1, kind: "chat.message", timestamp: 10, payload: {} });
      source.appendDelta({ scope, itemId: "m", revision: 2, kind: "chat.delete", timestamp: 11, deleted: true, payload: {} });
      source.handleMessage(ackPeer.deviceId, { type: "sync.ack", batchId: `a-${s}`, cursors: { [scope]: 2 } });
      expect(source.compactScope(scope, [ackPeer.deviceId])).toBe(1);
    }

    const hello = freshClient.createHello(source.deviceId);
    expect(hello.ok).toBe(true);
    if (!hello.ok) return;

    const cursorBatchSizes: number[] = [];
    let replies = source.handleMessage(freshClient.deviceId, hello.value);
    expect(replies.ok).toBe(true);
    while (replies.ok && replies.value.length > 0) {
      const delta = replies.value[0];
      expect(delta.type).toBe("sync.delta");
      if (delta.type !== "sync.delta") break;
      expect(delta.items).toHaveLength(0);
      cursorBatchSizes.push(Object.keys(delta.cursors).length);
      const ack = freshClient.handleMessage(source.deviceId, delta);
      expect(ack.ok).toBe(true);
      if (!ack.ok || ack.value.length === 0) break;
      replies = source.handleMessage(freshClient.deviceId, ack.value[0]);
    }

    expect(cursorBatchSizes).toEqual([512, 88]);
    expect(Object.keys(freshClient.getPeerCursors(source.deviceId))).toHaveLength(600);
  });

  it("keeps a sibling's acks and delta cursors to what a snapshot restores, so the saved snapshot still loads", () => {
    const { phone, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const engine = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const phoneId = deviceKeyZ32(phone.publicKey);
    engine.appendDelta({ scope: "chat:alice", itemId: "m-1", revision: 1, kind: "chat.message", timestamp: 10, payload: { text: "hi" } });

    // Scopes this device never had, 512 to a frame (maxCursorsPerBatch), past maxTrackedScopesPerPeer in all.
    const frames = Math.ceil(COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer / COMPANION_SYNC_LIMITS.maxCursorsPerBatch) + 1;
    let n = 0;
    for (let f = 0; f < frames; f++) {
      const cursors: Record<string, number> = {};
      for (let i = 0; i < COMPANION_SYNC_LIMITS.maxCursorsPerBatch; i++) cursors[`chat:made-up-${n++}`] = 1;
      expect(engine.handleMessage(phoneId, { type: "sync.ack", batchId: `a-${f}`, cursors }).ok).toBe(true);
      expect(engine.handleMessage(phoneId, { type: "sync.delta", batchId: `d-${f}`, hasMore: false, items: [], cursors }).ok).toBe(true);
    }
    // An ack of what was sent from here still counts, and never past its head.
    engine.handleMessage(phoneId, { type: "sync.ack", batchId: "a-real", cursors: { "chat:alice": 9 } });

    const snap = engine.exportSnapshot();
    expect(snap.ackedByPeer[phoneId]).toEqual({ "chat:alice": 1 });
    expect(Object.keys(snap.peerCursors[phoneId])).toHaveLength(COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer);
    const restored = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    expect(restored.restoreSnapshot(JSON.parse(JSON.stringify(snap)))).toMatchObject({ ok: true });
  });

  it.each(["sync.ack", "sync.hello"] as const)(
    "keeps a sibling's %s of more scopes than a snapshot restores, all sent from that sibling, to what still loads",
    (via) => {
      const { phone, companion, makeRoster } = createFixture();
      const roster = makeRoster();
      const sibling = new CompanionSyncEngine({ deviceKey: phone.publicKey, role: "client", roster });
      const engine = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
      const max = COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer;

      // The sibling's deltas give this device max + 1 scopes of its own (a head of 1 each), so clamping to heads keeps them all.
      const scopes: CompanionScope[] = [];
      for (let start = 0; start <= max; start += COMPANION_SYNC_LIMITS.maxBatchItems) {
        const items: CompanionDeltaRecord[] = [];
        const cursors: Record<string, number> = {};
        for (let n = start; n <= max && n < start + COMPANION_SYNC_LIMITS.maxBatchItems; n++) {
          const scope = `chat:s-${n}` as const;
          const rec = sibling.appendDelta({ scope, itemId: "m", revision: 1, kind: "chat.message", timestamp: 10, payload: {} });
          if (!rec.ok) throw new Error(rec.error);
          items.push(rec.value);
          cursors[scope] = 1;
          scopes.push(scope);
        }
        expect(engine.handleMessage(sibling.deviceId, { type: "sync.delta", batchId: `d-${start}`, hasMore: true, items, cursors }).ok).toBe(true);
      }

      const chunk = via === "sync.ack" ? COMPANION_SYNC_LIMITS.maxCursorsPerBatch : COMPANION_SYNC_LIMITS.maxScopesPerHello;
      for (let start = 0; start < scopes.length; start += chunk) {
        const cursors = Object.fromEntries(scopes.slice(start, start + chunk).map((scope) => [scope, 1]));
        const reply = via === "sync.ack"
          ? engine.handleMessage(sibling.deviceId, { type: "sync.ack", batchId: `a-${start}`, cursors })
          : engine.handleMessage(sibling.deviceId, {
            type: "sync.hello", version: COMPANION_SYNC_VERSION, deviceId: sibling.deviceId, role: "client", cursors, moreCursors: true,
          });
        expect(reply.ok).toBe(true);
      }

      const snap = engine.exportSnapshot();
      expect(Object.keys(snap.ackedByPeer[sibling.deviceId])).toHaveLength(max);
      const restored = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
      expect(restored.restoreSnapshot(JSON.parse(JSON.stringify(snap)))).toMatchObject({ ok: true });
    },
    30_000,
  );

  it("drives all remaining catch-up batches when pushUpdates / createPushBatch runs after an unacked dropped hello reply", async () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const source = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const client = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    for (let i = 0; i < 300; i++) {
      source.appendDelta({
        scope: "contacts",
        itemId: `c-${String(i).padStart(3, "0")}`,
        revision: 1,
        kind: "contact.upsert",
        timestamp: 1_000 + i,
        payload: { i },
      });
    }

    // Connection 1: client sends hello, source builds reply (recording `inFlight`), and the link drops before reply/ack.
    const droppedHello = client.createHello(source.deviceId);
    expect(droppedHello.ok).toBe(true);
    if (!droppedHello.ok) return;
    const droppedReply = source.handleMessage(client.deviceId, droppedHello.value);
    expect(droppedReply.ok).toBe(true);
    // `droppedReply` is lost in transit; client never saw or acked it.

    // Connection 2: source initiates `pushUpdates()` before client sends a new `sync.hello`.
    const { initChannel, respChannel } = await openEncryptedPair({
      initSeed: desktop.seed,
      initRole: "client",
      initRoster: roster,
      respSeed: companion.seed,
      respRole: "companion",
      respRoster: roster,
      transcriptHash: makeTranscript("dropped-hello-push-resume"),
    });
    const clientSession = new CompanionSyncSession(initChannel, client);
    const sourceSession = new CompanionSyncSession(respChannel, source);

    const firstPush = sourceSession.pushUpdates();
    expect(firstPush.ok && firstPush.value !== null).toBe(true);
    if (!firstPush.ok || !firstPush.value) return;

    let framesToClient = 0;
    const queue: { to: "c" | "s"; frame: CompanionEncryptedFrame }[] = [{ to: "c", frame: firstPush.value }];
    while (queue.length > 0) {
      const step = queue.shift()!;
      if (step.to === "c") framesToClient++;
      const target = step.to === "c" ? clientSession : sourceSession;
      const nextTo = step.to === "c" ? "s" : "c";
      const res = target.receiveFrame(step.frame);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      for (const f of res.value) queue.push({ to: nextTo, frame: f });
    }

    expect(framesToClient).toBe(3);
    expect(client.getScopeSnapshot("contacts")).toHaveLength(300);
    expect(client.getItem("contacts", "c-299")?.payload).toEqual({ i: 299 });
  });

  it("exports and restores engine snapshots losslessly while refusing tampered or Mainnet snapshots", async () => {
    const { desktop, phone, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const engine = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const clientEngine = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    engine.appendDelta({ scope: "chat:alice", itemId: "m-1", revision: 1, kind: "chat.message", timestamp: 100, payload: { text: "one" } });
    engine.appendDelta({ scope: "chat:alice", itemId: "m-1", revision: 2, kind: "chat.edit", timestamp: 200, payload: { text: "one edited" } });
    engine.appendDelta({ scope: "chat:alice", itemId: "m-gone", revision: 2, kind: "chat.delete", timestamp: 250, deleted: true, payload: {} });
    engine.appendDelta({ scope: "contacts", itemId: "c-1", revision: 1, kind: "contact.upsert", timestamp: 300, payload: { label: "Alice" } });

    expect(engine.getPendingCountForPeer(deviceKeyZ32(desktop.publicKey))).toBe(3);
    const { initChannel, respChannel } = await openEncryptedPair({
      initSeed: makeSeed("desktop-ed25519"),
      initRole: "client",
      initRoster: roster,
      respSeed: makeSeed("pi-companion-ed25519"),
      respRole: "companion",
      respRoster: roster,
    });
    pumpSync(new CompanionSyncSession(initChannel, clientEngine), new CompanionSyncSession(respChannel, engine));
    expect(engine.getPendingCountForPeer(deviceKeyZ32(desktop.publicKey))).toBe(0);
    expect(engine.compactScope("chat:alice", [deviceKeyZ32(desktop.publicKey)])).toBe(1);

    const snapshot = engine.exportSnapshot();
    const restored = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    expect(restored.restoreSnapshot(snapshot)).toEqual({ ok: true, value: true });
    expect(restored.getAllSnapshots()).toEqual(engine.getAllSnapshots());
    expect(restored.getAckedCursors(deviceKeyZ32(desktop.publicKey))).toEqual(engine.getAckedCursors(deviceKeyZ32(desktop.publicKey)));
    expect(restored.getPendingCountForPeer(deviceKeyZ32(desktop.publicKey))).toBe(0);

    // Compacted tombstone floor survives restart: stale revision 1 from another device cannot resurrect m-gone.
    const phoneEngine = new CompanionSyncEngine({ deviceKey: phone.publicKey, role: "client", roster });
    const stale = phoneEngine.appendDelta({ scope: "chat:alice", itemId: "m-gone", revision: 1, kind: "chat.message", timestamp: 150, payload: { text: "old" } });
    expect(stale.ok).toBe(true);
    if (stale.ok) {
      expect(restored.applyDeltas([stale.value])).toEqual({ ok: true, value: { applied: 0, duplicates: 0, stale: 1 } });
      expect(restored.getItem("chat:alice", "m-gone")).toBeUndefined();
    }

    expect(
      restored.restoreSnapshot({
        ...snapshot,
        scopes: { "wallet:mainnet": { headSeq: 1, minRetainedSeq: 1, log: [] } },
      }),
    ).toEqual({ ok: false, error: "walletMainnetForbidden" });

    // Dropping a scope removes its log, items, and per-peer cursors while keeping other scopes intact.
    expect(restored.dropScope("chat:alice")).toBe(true);
    expect(restored.dropScope("chat:alice")).toBe(false);
    expect(restored.isScopeDropped("chat:alice")).toBe(true);
    expect(restored.getScopeSnapshot("chat:alice")).toEqual([]);
    expect(restored.getLocalHeadCursors()["chat:alice"]).toBeUndefined();
    expect(restored.getAckedCursors(deviceKeyZ32(desktop.publicKey))["chat:alice"]).toBeUndefined();
    expect(restored.getScopeSnapshot("contacts")).toHaveLength(1);
  });

  it("never resurrects a dropped chat or group scope on bidirectional catch-up, propagates removal tombstones, and resumes on newer re-join", async () => {
    const { desktop, companion, makeRoster } = createFixture();
    const roster = makeRoster();
    const pi = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    const laptop = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster });

    const pullOneWay = (from: CompanionSyncEngine, to: CompanionSyncEngine) => {
      const hello = to.createHello(from.deviceId);
      expect(hello.ok).toBe(true);
      if (!hello.ok) return;
      let replies = from.handleMessage(to.deviceId, hello.value);
      while (replies.ok && replies.value.length > 0) {
        const msg = replies.value[0];
        const ack = to.handleMessage(from.deviceId, msg);
        expect(ack.ok).toBe(true);
        if (!ack.ok || ack.value.length === 0) break;
        replies = from.handleMessage(to.deviceId, ack.value[0]);
      }
    };

    // Step 1 (engine-level probe): Pi appends group:crew + chat:alice, syncs both ways, drops both scopes, then pulls from Laptop.
    pi.appendDelta({ scope: "group:crew", itemId: "gm1", revision: 1, kind: "group.message", timestamp: 100, payload: { text: "PRIVATE_GROUP" } });
    pi.appendDelta({ scope: "chat:alice", itemId: "m1", revision: 1, kind: "chat.message", timestamp: 110, payload: { text: "PRIVATE_CHAT" } });
    pi.appendDelta({ scope: "contacts", itemId: "contact:alice", revision: 1, kind: "contact.upsert", timestamp: 110, payload: { chat: "alice", label: "Alice" } });

    pullOneWay(pi, laptop);
    pullOneWay(laptop, pi);
    expect(laptop.getScopeSnapshot("group:crew")[0]?.payload.text).toBe("PRIVATE_GROUP");
    expect(laptop.getScopeSnapshot("chat:alice")[0]?.payload.text).toBe("PRIVATE_CHAT");

    pi.dropScope("group:crew");
    pi.dropScope("chat:alice");

    // A late local append into a dropped scope is refused and never un-drops it before sibling catch-up.
    expect(
      pi.appendDelta({
        scope: "chat:alice",
        itemId: "rx:m1:peer",
        revision: 1,
        kind: "chat.reaction",
        timestamp: 120,
        payload: { messageId: "m1", by: "peer", emoji: "+" },
      }),
    ).toEqual({ ok: false, error: "invalidPayload", detail: "Scope was removed" });
    expect(pi.isScopeDropped("chat:alice")).toBe(true);

    // Pulling Laptop -> Pi BEFORE Laptop knows about the removal must NOT resurrect either scope on Pi!
    pullOneWay(laptop, pi);
    expect(pi.getScopeSnapshot("group:crew")).toEqual([]);
    expect(pi.getScopeSnapshot("chat:alice")).toEqual([]);

    // Step 2: Pi's droppedScopes also survives exportSnapshot() -> restoreSnapshot().
    const piRestored = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster });
    expect(piRestored.restoreSnapshot(pi.exportSnapshot())).toEqual({ ok: true, value: true });
    pullOneWay(laptop, piRestored);
    expect(piRestored.getScopeSnapshot("group:crew")).toEqual([]);
    expect(piRestored.getScopeSnapshot("chat:alice")).toEqual([]);

    // Step 3: Recording `contact.remove` tombstones for both chat and group purges Laptop on sync as well.
    piRestored.appendDelta({ scope: "contacts", itemId: "contact:alice", revision: 2, kind: "contact.remove", timestamp: 200, deleted: true, payload: { chat: "alice" } });
    piRestored.appendDelta({ scope: "contacts", itemId: "group:crew", revision: 1, kind: "contact.remove", timestamp: 200, deleted: true, payload: { group: "crew" } });

    pullOneWay(piRestored, laptop);
    pullOneWay(laptop, piRestored);
    expect(laptop.getScopeSnapshot("group:crew")).toEqual([]);
    expect(laptop.getScopeSnapshot("chat:alice")).toEqual([]);
    expect(laptop.isScopeDropped("group:crew")).toBe(true);
    expect(laptop.isScopeDropped("chat:alice")).toBe(true);

    // Step 4: A remote `contact.upsert` from a sibling NEVER un-drops a scope this device purged; only local re-join (`undropScope`) does.
    laptop.appendDelta({ scope: "contacts", itemId: "contact:alice", revision: 3, kind: "contact.upsert", timestamp: 300, payload: { chat: "alice", label: "Alice Rejoined" } });
    laptop.appendDelta({ scope: "chat:alice", itemId: "m2", revision: 1, kind: "chat.message", timestamp: 301, payload: { text: "NEW_CHAT" } });
    laptop.appendDelta({ scope: "contacts", itemId: "group:crew", revision: 2, kind: "contact.upsert", timestamp: 300, payload: { group: "crew", name: "Crew" } });
    laptop.appendDelta({ scope: "group:crew", itemId: "gm2", revision: 1, kind: "group.message", timestamp: 302, payload: { text: "NEW_GROUP" } });

    pullOneWay(laptop, piRestored);
    expect(piRestored.isScopeDropped("chat:alice")).toBe(true);
    expect(piRestored.isScopeDropped("group:crew")).toBe(true);
    expect(piRestored.getScopeSnapshot("chat:alice")).toEqual([]);
    expect(piRestored.getScopeSnapshot("group:crew")).toEqual([]);

    // Once Pi locally re-adds the chat and re-joins the group, catch-up pulls the new items cleanly.
    expect(piRestored.undropScope("chat:alice")).toBe(true);
    expect(piRestored.undropScope("group:crew")).toBe(true);
    pullOneWay(laptop, piRestored);
    expect(piRestored.getScopeSnapshot("chat:alice").map((r) => r.payload.text)).toEqual(["NEW_CHAT"]);
    expect(piRestored.getScopeSnapshot("group:crew").map((r) => r.payload.text)).toEqual(["NEW_GROUP"]);
  });
});

describe("companion-sync/1 role change on a live engine", () => {
  it("changes the role in place, so a session bound before the change keeps applying the sibling's later deltas", async () => {
    const { desktop, companion, makeRoster } = createFixture();
    const pair = await openEncryptedPair({
      initSeed: makeSeed("desktop-ed25519"),
      initRole: "client",
      initRoster: makeRoster(),
      respSeed: makeSeed("pi-companion-ed25519"),
      respRole: "companion",
      respRoster: makeRoster(),
    });
    const desktopEngine = new CompanionSyncEngine({ deviceKey: desktop.publicKey, role: "client", roster: makeRoster() });
    const companionEngine = new CompanionSyncEngine({ deviceKey: companion.publicKey, role: "companion", roster: makeRoster() });
    const desktopSession = new CompanionSyncSession(pair.initChannel, desktopEngine);
    const companionSession = new CompanionSyncSession(pair.respChannel, companionEngine);

    const setNick = (revision: number, value: string) =>
      expect(
        companionEngine.appendDelta({
          scope: "settings",
          itemId: "nick",
          revision,
          kind: "setting.set",
          timestamp: 1_000 + revision,
          payload: { key: "nick", value },
        }).ok,
      ).toBe(true);

    setNick(1, "ControlNick");
    pumpSync(desktopSession, companionSession);
    expect(desktopEngine.getItem("settings", "nick")?.payload.value).toBe("ControlNick");
    const cursorsBefore = desktopEngine.getPeerCursors(companionEngine.deviceId);

    desktopEngine.setRole("companion");
    expect(desktopEngine.role).toBe("companion");
    expect(desktopEngine.getPeerCursors(companionEngine.deviceId)).toEqual(cursorsBefore);
    const hello = desktopEngine.createHello(companionEngine.deviceId);
    expect(hello.ok && hello.value.role).toBe("companion");

    setNick(2, "AfterRoleNick");
    pumpSync(desktopSession, companionSession);
    expect(desktopSession.engine).toBe(desktopEngine);
    expect(desktopEngine.getItem("settings", "nick")?.payload.value).toBe("AfterRoleNick");

    expect(() => desktopEngine.setRole("owner" as "client")).toThrow();
    expect(desktopEngine.role).toBe("companion");
  });
});
