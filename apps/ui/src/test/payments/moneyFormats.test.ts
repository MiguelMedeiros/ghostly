import { bech32 } from "@scure/base";
import { describe, expect, it } from "vitest";
import { ETHEREUM_USDT, SEPOLIA_TEST_USDT } from "@ghostly/core";
import { findMoney } from "../../lib/money";
import { previewText } from "../../lib/chatList";
import { addressChain, btcToSats, chainAccepts, findBitcoinAddress } from "../../lib/parse/money-bitcoin";
import { decodeBolt12Offer } from "../../lib/parse/money-bolt12";
import { decodeArkAddress } from "../../lib/parse/money-ark";
import { eip681Number, findUsdtAddress, isEvmAddress } from "../../lib/parse/money-usdt";
import { loadLocale, translatorFor } from "../../locales";
import { decodeMoneroAddress, findMoneroAddress, moneroBase58Decode, xmrToPiconero } from "../../lib/parse/money-monero";
import {
  BARK_MAINNET, BARK_TESTNET, BC1P, BC1Q, BOLT12_SPEC_MINIMAL, EVM, EVM_BAD_CASE, P2PKH, P2SH, TB1Q, TEST_P2PKH,
  XMR_INTEGRATED, XMR_MAINNET, XMR_STAGENET, XMR_STAGENET_INTEGRATED, XMR_STAGENET_SUBADDRESS, XMR_SUBADDRESS,
  XMR_TESTNET, XMR_TESTNET_INTEGRATED, arkadeAddress, bcrt1q, bolt12Offer, corrupt,
} from "./moneyFormatFixtures";
import { REGTEST_INVOICE } from "./fixtures";

// covers: payments.money.onchain-card, payments.money.bolt12-card, payments.money.ark-card, payments.money.usdt-card, payments.money.network

// A real regtest bolt11 is not needed: the Lightning parser has its own tests. This one is mainnet 21u.
const INVOICE = "lnbc21u1p42mkf2dqqpp56q3d9mfahf0974jqwy0yyfrg7zxksgxk7ufcc084yydhfx43daqqsp59g4z52329g4z52329g4z52329g4z52329g4z52329g4z52329g4q9qrsgqcqzyskhkhqar4dqgqfmarvdttr8x2nrp4txtamfupfftrnn4hmrp7s8ayen7hp2ye58jq8zu65rch9eplpxkhf3pf2nvuynhqxvkw5f7a2vgq486x8x";

describe("Bitcoin addresses: checksums and networks", () => {
  it.each([
    ["P2WPKH", BC1Q, "bitcoin"],
    ["P2TR (bech32m)", BC1P, "bitcoin"],
    ["upper-case bech32", BC1Q.toUpperCase(), "bitcoin"],
    ["testnet P2WPKH", TB1Q, "testnet"],
    ["regtest P2WPKH", bcrt1q(), "regtest"],
    ["P2PKH", P2PKH, "bitcoin"],
    ["P2SH", P2SH, "bitcoin"],
    ["testnet P2PKH", TEST_P2PKH, "testnet"],
  ])("reads a %s address's chain from its prefix", (_, address, chain) => {
    expect(addressChain(address)).toBe(chain);
  });

  it.each([
    ["a broken bech32 checksum", corrupt(BC1Q)],
    ["a broken base58 checksum", corrupt(P2PKH)],
    ["mixed case", "bc1qW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"],
    ["bech32m on a version 0 program", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh"],
    ["a regtest program under a testnet prefix", bcrt1q().replace(/^bcrt/, "tb")],
  ])("refuses %s", (_, address) => {
    expect(addressChain(address)).toBeNull();
  });

  it("says which network: bc/1/3 real money, tb/bcrt/m/n/2 test money", () => {
    expect(findBitcoinAddress(`send to ${BC1Q} please`)).toMatchObject({ request: { address: BC1Q, network: "mainnet", chain: "bitcoin" }, rest: `send to ${BC1Q} please` });
    expect(findBitcoinAddress(bcrt1q())?.request).toMatchObject({ network: "testnet", chain: "regtest" });
    expect(findBitcoinAddress(TB1Q)?.request).toMatchObject({ network: "testnet", chain: "testnet" });
    expect(findBitcoinAddress(TEST_P2PKH)?.request).toMatchObject({ network: "testnet" });
  });

  // guards: #8973
  it("keeps a bare address in the text where it was written, a lone address too, above its card", () => {
    expect(findBitcoinAddress(`  ${BC1Q}  `)?.rest).toBe(BC1Q);
    expect(findBitcoinAddress(`${BC1Q}, thanks`)?.rest).toBe(`${BC1Q}, thanks`);
    expect(findBitcoinAddress(`${BC1Q}\n${TB1Q}`)?.rest).toBe(`${BC1Q}\n${TB1Q}`);
    expect(findMoney(`my ark: ${BARK_TESTNET}`)?.rest).toBe(`my ark: ${BARK_TESTNET}`);
    expect(findMoney(BARK_TESTNET)?.rest).toBe(BARK_TESTNET);
    expect(findMoneroAddress(` ${XMR_SUBADDRESS}\n`)?.rest).toBe(XMR_SUBADDRESS);
    // A payment link is still cut out: its card holds it all.
    expect(findMoney(`pay bitcoin:${BC1Q}?amount=0.001 now`)?.rest).toBe("pay  now");
  });

  it("knows which test chain can pay which address", () => {
    expect(chainAccepts("regtest", bcrt1q())).toBe(true);
    expect(chainAccepts("signet", TB1Q)).toBe(true);
    expect(chainAccepts("mutinynet", TB1Q)).toBe(true);
    expect(chainAccepts("regtest", TB1Q)).toBe(false);
    expect(chainAccepts("bitcoin", TB1Q)).toBe(false);
  });
});

describe("BIP 21 links", () => {
  it.each([
    ["1", 100_000_000],
    ["0.001", 100_000],
    ["0.00000001", 1],
    [".5", 50_000_000],
    ["20999999.99999999", 2_099_999_999_999_999],
  ])("reads amount=%s as %d sats", (amount, sats) => {
    expect(btcToSats(amount)).toBe(sats);
  });

  it.each(["1e-3", "0.000000001", "-1", "abc", "0", "21000001", "1,5"])("refuses amount=%s", (amount) => {
    expect(btcToSats(amount)).toBeNull();
  });

  it("reads the address, amount, label, message and Lightning fallback", () => {
    const address = bcrt1q();
    const uri = `bitcoin:${address}?amount=0.0002&label=Luke%20Jr&message=Donation+for%20the%20project&lightning=${INVOICE}`;
    // A mainnet invoice is not the same payment as a regtest address: left out.
    expect(findMoney(`here: ${uri}.`)).toEqual({
      type: "onchain",
      request: { address, chain: "regtest", network: "testnet", amountSat: 20_000, label: "Luke Jr", message: "Donation for the project", uri: `bitcoin:${address}?amount=0.0002&label=Luke%20Jr&message=Donation%20for%20the%20project` },
      rest: "here: .",
    });
    const mainnet = findMoney(`BITCOIN:${BC1Q.toUpperCase()}?amount=0.000021&lightning=${INVOICE}`);
    expect(mainnet).toMatchObject({ type: "onchain", request: { address: BC1Q.toUpperCase(), network: "mainnet", amountSat: 2100, lightning: { amountSat: 2100 } } });
  });

  it("keeps the Lightning fallback only when it is the same payment: the link's amount, a link that may be paid", () => {
    const address = bcrt1q();
    const fallback = (query: string) => (findMoney(`bitcoin:${address}?${query}`) as { request: { lightning?: unknown; unsupported?: string[] } }).request;
    // The 250,000-sat invoice beside the same amount: the same payment.
    expect(fallback(`amount=0.0025&lightning=${REGTEST_INVOICE}`).lightning).toMatchObject({ amountSat: 250_000 });
    // Beside another amount it is another payment: left out, the link is still paid on-chain for its own amount.
    expect(fallback(`amount=0.00001&lightning=${REGTEST_INVOICE}`)).toMatchObject({ amountSat: 1000 });
    expect(fallback(`amount=0.00001&lightning=${REGTEST_INVOICE}`).lightning).toBeUndefined();
    expect(fallback(`lightning=${REGTEST_INVOICE}`).lightning).toBeUndefined();
    // An invoice for any amount is not the link's amount either.
    const anyAmount = bech32.encode("lnbcrt", bech32.decode(REGTEST_INVOICE as `${string}1${string}`, false).words, false);
    expect(findMoney(anyAmount)).toMatchObject({ type: "lightning", invoice: { network: "regtest", amountSat: null } });
    expect(fallback(`amount=0.0025&lightning=${anyAmount}`).lightning).toBeUndefined();
    expect(fallback(`lightning=${anyAmount}`).lightning).toMatchObject({ amountSat: null });
    // A link that must not be paid is not paid over Lightning either.
    expect(fallback(`amount=0.0025&req-somethingnew=1&lightning=${REGTEST_INVOICE}`)).toMatchObject({ unsupported: ["req-somethingnew"] });
    expect(fallback(`amount=0.0025&req-somethingnew=1&lightning=${REGTEST_INVOICE}`).lightning).toBeUndefined();
    expect(fallback(`amount=1e3&lightning=${REGTEST_INVOICE}`).lightning).toBeUndefined();
  });

  it("reads nothing as money in a link with no address that must not be paid", () => {
    const ark = arkadeAddress("tark");
    expect(findMoney(`bitcoin:?req-somethingnew=1&lightning=${REGTEST_INVOICE}`)).toBeNull();
    expect(findMoney(`bitcoin:?lno=${BOLT12_SPEC_MINIMAL}&req-somethingnew=1`)).toBeNull();
    expect(findMoney(`bitcoin:?ark=${ark}&req-somethingnew=1`)).toBeNull();
    // An amount it cannot read is not turned into "any amount".
    expect(findMoney(`bitcoin:?ark=${ark}&amount=1e3`)).toBeNull();
    expect(previewText(`bitcoin:?ark=${ark}&amount=1e3`)).toBe(`bitcoin:?ark=${ark}&amount=1e3`);
    // A known parameter written as required is fine.
    expect(findMoney(`bitcoin:?ark=${ark}&req-amount=0.00005`)).toMatchObject({ type: "ark" });
  });

  it("reads a known parameter written as required as that parameter, never as missing", () => {
    const uriOf = (text: string) => (findMoney(text) as { request: { uri?: string } }).request.uri;
    const ark = arkadeAddress("tark");
    expect(findMoney(`bitcoin:?ark=${ark}&req-amount=0.00005`)).toMatchObject({ type: "ark", request: { amountSat: 5000 } });
    expect(findMoney(`bitcoin:${BC1Q}?req-amount=0.0025&req-label=Rent`)).toMatchObject({ type: "onchain", request: { amountSat: 250_000, label: "Rent" } });
    expect(uriOf(`bitcoin:${BC1Q}?req-amount=0.0025`)).toBe(`bitcoin:${BC1Q}?amount=0.0025`);
    // An amount it cannot read is not turned into "any amount", written as required or not.
    expect(findMoney(`bitcoin:${BC1Q}?req-amount=1e3`)).toMatchObject({ type: "onchain", request: { unsupported: ["amount"] } });
    expect(findMoney(`bitcoin:?ark=${ark}&req-amount=1e3`)).toBeNull();
    // The same parameter twice, once required, with two values: which one is meant is not guessed, the link is not paid.
    expect(findMoney(`bitcoin:${BC1Q}?amount=0.001&req-amount=0.5`)).toMatchObject({ type: "onchain", request: { unsupported: ["req-amount"] } });
    expect(uriOf(`bitcoin:${BC1Q}?amount=0.001&req-amount=0.5`)).toBe(`bitcoin:${BC1Q}?amount=0.001&req-amount=0.5`);
    expect(findMoney(`bitcoin:?ark=${ark}&amount=0.00005&req-amount=0.5`)).toBeNull();
    // Twice with the same value is the same link.
    expect(findMoney(`bitcoin:${BC1Q}?amount=0.001&req-amount=0.001`)).toMatchObject({ type: "onchain", request: { amountSat: 100_000 } });
    expect((findMoney(`bitcoin:${BC1Q}?amount=0.001&req-amount=0.001`) as { request: { unsupported?: string[] } }).request.unsupported).toBeUndefined();
  });

  it("reads nothing as money in a link it cannot read: too long, an address it does not know", () => {
    const padded = `bitcoin:${bcrt1q()}?amount=0.0025&req-somethingnew=1&label=${"x".repeat(4100)}&lightning=${REGTEST_INVOICE}`;
    expect(findMoney(padded)).toBeNull();
    expect(findMoney(`bitcoin:${bcrt1q()}?amount=0.0025&label=${"x".repeat(4100)}&lightning=${REGTEST_INVOICE}`)).toBeNull();
    for (const address of [corrupt(bcrt1q()), "tsp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6"]) {
      expect(findMoney(`bitcoin:${address}?amount=0.0025&req-somethingnew=1&lightning=${REGTEST_INVOICE}`)).toBeNull();
      expect(findMoney(`bitcoin:${address}?amount=0.00001&lightning=${REGTEST_INVOICE}`)).toBeNull();
      expect(findMoney(`bitcoin:${address}?lightning=${REGTEST_INVOICE}`)).toBeNull();
    }
    // A link it does read still wins over one it cannot, wherever they are.
    expect(findMoney(`bitcoin:${corrupt(bcrt1q())} or bitcoin:${bcrt1q()}?amount=0.0025`)).toMatchObject({ type: "onchain", request: { address: bcrt1q(), amountSat: 250_000 } });
  });

  it("offers the invoice of a link with no address only for the link's amount", () => {
    expect(findMoney(`bitcoin:?amount=0.00001&lightning=${REGTEST_INVOICE}`)).toBeNull();
    const anyAmount = bech32.encode("lnbcrt", bech32.decode(REGTEST_INVOICE as `${string}1${string}`, false).words, false);
    expect(findMoney(`bitcoin:?amount=0.00001&lightning=${anyAmount}`)).toBeNull();
    expect(findMoney(`bitcoin:?amount=0.0025&lightning=${REGTEST_INVOICE}`)).toMatchObject({ type: "lightning", invoice: { amountSat: 250_000 } });
    expect(findMoney(`bitcoin:?lightning=${REGTEST_INVOICE}`)).toMatchObject({ type: "lightning", invoice: { amountSat: 250_000 } });
  });

  it("keeps a link it cannot fully read from being paid: unknown req- parameters, an unreadable amount", () => {
    expect(findMoney(`bitcoin:${BC1Q}?req-somethingnew=1`)).toMatchObject({ type: "onchain", request: { unsupported: ["req-somethingnew"] } });
    expect(findMoney(`bitcoin:${BC1Q}?amount=1e3`)).toMatchObject({ type: "onchain", request: { unsupported: ["amount"] } });
    // An optional parameter it does not know is fine.
    expect(findMoney(`bitcoin:${BC1Q}?somethingnew=1`)).toMatchObject({ type: "onchain", request: { address: BC1Q } });
    expect((findMoney(`bitcoin:${BC1Q}?somethingnew=1`) as { request: { unsupported?: string[] } }).request.unsupported).toBeUndefined();
  });

  it("reads a link with no address as what it carries: an invoice, an offer, an Ark address", () => {
    expect(findMoney(`bitcoin:?lightning=${INVOICE}`)).toMatchObject({ type: "lightning", invoice: { amountSat: 2100 }, rest: "" });
    expect(findMoney(`bitcoin:?lno=${BOLT12_SPEC_MINIMAL}`)).toMatchObject({ type: "bolt12", rest: "" });
    const ark = arkadeAddress("tark");
    expect(findMoney(`pay bitcoin:?ark=${ark}&amount=0.00005`)).toMatchObject({ type: "ark", request: { address: ark, kind: "arkade", network: "testnet", amountSat: 5000 }, rest: "pay" });
  });

  it("hands a wallet the link it read, not the text: no dropped leg, no second amount", () => {
    const uriOf = (text: string) => (findMoney(text) as { request: { uri?: string } }).request.uri;
    // A test address with a mainnet invoice: the card is test money, so what it hands out carries no lnbc.
    expect(uriOf(`pay me here bitcoin:${TB1Q}?amount=0.00001&lightning=${INVOICE}`)).toBe(`bitcoin:${TB1Q}?amount=0.00001`);
    expect(uriOf(`bitcoin:${BC1Q}?amount=0.000021&lightning=${INVOICE.toUpperCase()}`)).toBe(`bitcoin:${BC1Q}?amount=0.000021&lightning=${INVOICE}`);
    // Legs the on-chain card does not show, and a repeated amount read one way here and maybe another elsewhere.
    expect(uriOf(`bitcoin:${TB1Q}?lno=${BOLT12_SPEC_MINIMAL}&ark=${arkadeAddress("ark")}&AMOUNT=0.00001&amount=1`)).toBe(`bitcoin:${TB1Q}?amount=0.00001`);
    // What keeps this app from paying keeps a wallet from paying too.
    expect(uriOf(`bitcoin:${BC1Q}?req-somethingnew=1&somethingelse=2`)).toBe(`bitcoin:${BC1Q}?req-somethingnew=1`);
    expect(uriOf(`bitcoin:${BC1Q}?amount=1e3`)).toBe(`bitcoin:${BC1Q}?amount=1e3`);
    const ark = arkadeAddress("tark");
    expect(uriOf(`bitcoin:?ark=${ark}&amount=0.00005&amount=1&lightning=${INVOICE}`)).toBe(`bitcoin:?ark=${ark}&amount=0.00005`);
  });

  it("reads a link whose label or message ends in half a character: it is left out of what a wallet gets", () => {
    const uriOf = (text: string) => (findMoney(text) as { request: { uri?: string } }).request.uri;
    // The label is cut at 140: here the cut falls inside an emoji.
    expect(uriOf(`bitcoin:${BC1Q}?amount=0.001&label=${"a".repeat(139)}%F0%9F%98%80`)).toBe(`bitcoin:${BC1Q}?amount=0.001&label=${"a".repeat(139)}`);
    expect(uriOf(`bitcoin:${BC1Q}?message=${"b".repeat(139)}\u{1F600}&label=ok%20\u{1F600}`)).toBe(`bitcoin:${BC1Q}?label=ok%20%F0%9F%98%80&message=${"b".repeat(139)}`);
    // Half a pair written as it is, in a field and in what keeps the link from being paid.
    expect(uriOf(`bitcoin:${BC1Q}?label=x\uD83Dy&req-new=\uDE00z`)).toBe(`bitcoin:${BC1Q}?req-new=z&label=xy`);
    expect(previewText(`bitcoin:${BC1Q}?label=${"a".repeat(139)}%F0%9F%98%80`)).toBeTruthy();
  });

  it("ends before a direction mark typed after it, keeping an emoji", () => {
    // An Arabic or Hebrew keyboard puts a mark before the full stop: the address kept it and no card was shown.
    expect(findMoney(`ادفع bitcoin:${BC1Q}‏.`)).toMatchObject({ type: "onchain", request: { address: BC1Q } });
    expect(findMoney(`ادفع bitcoin:${BC1Q}?amount=0.001‏.`)).toMatchObject({ type: "onchain", request: { amountSat: 100_000 } });
    expect(findMoney(`bitcoin:${BC1Q}?label=Pizza%20\u{1F355}⁩`)).toMatchObject({ request: { label: "Pizza \u{1F355}" } });
    expect(findUsdtAddress(`usdt ethereum:${EVM}@137‎`)?.request.uri).toBe(`ethereum:${EVM}@137`);
  });

  it("is not fooled by a link with a bad address", () => {
    expect(findMoney(`bitcoin:${corrupt(BC1Q)}?amount=1 and some words to make it long`)).toBeNull();
  });
});

describe("BOLT 12 offers", () => {
  it("decodes BOLT 12's own minimal vector: Bitcoin, no amount", () => {
    expect(decodeBolt12Offer(BOLT12_SPEC_MINIMAL)).toMatchObject({ network: "mainnet", chain: "bitcoin", description: "Test vectors" });
  });

  it("reads the network from offer_chains, and the amount, description and issuer", () => {
    expect(decodeBolt12Offer(bolt12Offer({ chains: ["regtest"], amountMsat: 21_000_000, description: "Coffee", issuer: "Café" }))).toMatchObject({
      network: "testnet", chain: "regtest", amountSat: 21_000, description: "Coffee", issuer: "Café",
    });
    expect(decodeBolt12Offer(bolt12Offer({ chains: ["signet"] }))).toMatchObject({ network: "testnet", chain: "signet" });
    // An offer for Bitcoin and a test chain is read as real money.
    expect(decodeBolt12Offer(bolt12Offer({ chains: ["regtest", "bitcoin"] }))).toMatchObject({ network: "mainnet" });
    expect(decodeBolt12Offer(bolt12Offer({ currency: "USD", amountMsat: 500 }))).toMatchObject({ currency: "USD", currencyAmount: 500n });
  });

  it("accepts an offer split with + and whitespace, in upper case", () => {
    const offer = bolt12Offer({ description: "split" });
    const split = `${offer.slice(0, 30)}+\n  ${offer.slice(30)}`;
    expect(decodeBolt12Offer(split)?.offer).toBe(offer);
    expect(decodeBolt12Offer(offer.toUpperCase())?.offer).toBe(offer);
  });

  it.each([
    ["no issuer key or path", "lno1pgx9getnwss8vetrw3hhyuck"],
    ["mixed case", BOLT12_SPEC_MINIMAL.slice(0, 20) + BOLT12_SPEC_MINIMAL.slice(20).toUpperCase()],
    ["a cut-off stream", BOLT12_SPEC_MINIMAL.slice(0, -10)],
    ["a word that is not bech32", "lno1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
  ])("refuses %s", (_, text) => {
    expect(decodeBolt12Offer(text)).toBeNull();
  });

  // Its amount was read as millisats when the code could not be read: 1,000,000 units of a currency showed "1,000 sats".
  it.each([
    ["empty", new Uint8Array()],
    ["not UTF-8", Uint8Array.of(0xff, 0x53, 0x44)],
    ["not three letters", "US"],
    ["not an ISO 4217 code's letters", "u$d"],
  ])("refuses an offer whose offer_currency is %s, never reading its amount as sats", (_, currency) => {
    expect(decodeBolt12Offer(bolt12Offer({ currency, amountMsat: 1_000_000, description: "Dinner" }))).toBeNull();
  });

  it("finds an offer in a message, bare or with lightning:", () => {
    const offer = bolt12Offer({ chains: ["regtest"], description: "tip jar" });
    expect(findMoney(`my tip jar: lightning:${offer} thanks`)).toMatchObject({ type: "bolt12", offer: { offer, network: "testnet" }, rest: "my tip jar:  thanks" });
  });
});

describe("Ark addresses", () => {
  it("tells Arkade (version 0) from Bark (version 1), and the network from the prefix", () => {
    expect(decodeArkAddress(arkadeAddress("tark"))).toEqual({ kind: "arkade", network: "testnet" });
    expect(decodeArkAddress(arkadeAddress("ark"))).toEqual({ kind: "arkade", network: "mainnet" });
    expect(decodeArkAddress(BARK_TESTNET)).toEqual({ kind: "bark", network: "testnet" });
    expect(decodeArkAddress(BARK_MAINNET)).toEqual({ kind: "bark", network: "mainnet" });
  });

  it.each([
    ["a broken checksum", corrupt(BARK_TESTNET)],
    ["another prefix", arkadeAddress("tark").replace(/^tark/, "bark")],
    ["a truncated Arkade payload", "tark1qqellv77udfmr20tun8dvju5vgudpf9vxe8jwhthrkn26fz96pawqfdy8nk05rsmrf8h94"],
  ])("refuses %s", (_, text) => {
    expect(decodeArkAddress(text)).toBeNull();
  });

  it("finds one in a message", () => {
    expect(findMoney(`my ark: ${BARK_TESTNET}`)).toMatchObject({ type: "ark", request: { address: BARK_TESTNET, kind: "bark", network: "testnet" }, rest: `my ark: ${BARK_TESTNET}` });
  });
});

describe("USDT addresses", () => {
  it("checks EIP-55 on mixed-case addresses only", () => {
    expect(isEvmAddress(EVM)).toBe(true);
    expect(isEvmAddress(EVM.toLowerCase())).toBe(true);
    expect(isEvmAddress(EVM_BAD_CASE)).toBe(false);
    expect(isEvmAddress(ETHEREUM_USDT)).toBe(true);
  });

  it.each([["1500000", 1_500_000n], ["1.5e6", 1_500_000n], ["2e0", 2n], ["1.25e1", null], ["-1", null]])("reads the EIP-681 number %s", (text, value) => {
    expect(eip681Number(text)).toBe(value);
  });

  it("reads a fraction's zeros in one pass: a contact's long run of them costs its length, not its square", () => {
    expect(eip681Number(`2.5${"0".repeat(50)}e1`)).toBe(25n);
    // Each bubble reads its link's amount (up to 4 KiB of it) as it is drawn, 100 at a chat's open.
    const cost = (n: number) => {
      const text = `1.${"0".repeat(n)}1e3`;
      const start = performance.now();
      expect(eip681Number(text)).toBeNull();
      return performance.now() - start;
    };
    cost(1_000);
    const quarter = cost(8_000), whole = cost(32_000);
    expect(whole).toBeLessThan(10 * Math.max(quarter, 25));
  });

  it("reads a transfer link: the token, the chain (network), the recipient and the amount", () => {
    const uri = `ethereum:${ETHEREUM_USDT}@1/transfer?address=${EVM}&uint256=2.5e6`;
    const handedOut = `ethereum:${ETHEREUM_USDT.toLowerCase()}@1/transfer?address=${EVM}&uint256=2500000`;
    expect(findMoney(`pay me ${uri}`)).toEqual({ type: "usdt", request: { recipient: EVM, chainId: 1, network: "mainnet", token: ETHEREUM_USDT.toLowerCase(), amount: 2_500_000n, uri: handedOut }, rest: "pay me" });
    expect(findUsdtAddress(`ethereum:${SEPOLIA_TEST_USDT}@11155111/transfer?address=${EVM}`)?.request).toMatchObject({ network: "testnet", chainId: 11155111 });
    // What a wallet gets is what the card read: the first amount only, no ether `value` beside the transfer.
    expect(findUsdtAddress(`usdt ethereum:${SEPOLIA_TEST_USDT}@11155111/transfer?address=${EVM}&uint256=1&uint256=9e6&value=1e18`)?.request.uri)
      .toBe(`ethereum:${SEPOLIA_TEST_USDT.toLowerCase()}@11155111/transfer?address=${EVM}&uint256=1`);
    expect(findUsdtAddress(`usdt ethereum:${EVM}@11155111?value=1e18`)?.request.uri).toBe(`ethereum:${EVM}@11155111`);
  });

  it("is conservative: a bare 0x address needs USDT named, and then says no network", () => {
    expect(findMoney(`my USDT address is ${EVM}`)).toEqual({ type: "usdt", request: { recipient: EVM }, rest: `my USDT address is ${EVM}` });
    expect(findMoney(`the contract is at ${EVM}, have a look at it please`)).toBeNull();
    // A transfer of a token that is not a known USDT, with nothing saying USDT: not a USDT card.
    expect(findMoney(`ethereum:${EVM}@1/transfer?address=${EVM}&uint256=1`)).toBeNull();
    // An unknown chain: shown without a network, never paid.
    expect(findUsdtAddress(`usdt ethereum:${EVM}@137`)?.request).toEqual({ recipient: EVM, chainId: 137, uri: `ethereum:${EVM}@137` });
    // A bad checksum is nobody's address.
    expect(findMoney(`my USDT address is ${EVM_BAD_CASE}`)).toBeNull();
  });

  it("a transfer of another token is never read as USDT, whatever the message says", () => {
    const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", SEPOLIA_USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
    // Where the chain's USDT is known, another contract is not a USDT card: the message stays text.
    expect(findMoney(`pay me the USDT: ethereum:${WBTC}@1/transfer?address=${EVM}&uint256=100000000`)).toBeNull();
    expect(findMoney(`USDT please ethereum:${SEPOLIA_USDC}@11155111/transfer?address=${EVM}&uint256=2500000`)).toBeNull();
    // Where it is not known, the contract cannot be checked: no amount read with USDT's decimals, and the QR is
    // the recipient's address, never that contract's transfer.
    for (const chain of ["", "@137", "@31337"]) {
      const request = findUsdtAddress(`USDT: ethereum:${WBTC}${chain}/transfer?address=${EVM}&uint256=100000000`)?.request;
      expect(request?.recipient).toBe(EVM);
      expect(request?.amount).toBeUndefined();
      expect(request?.uri).toBeUndefined();
    }
  });
});

describe("false positives: ordinary text stays text", () => {
  it.each([
    "hello there, how are you doing today my friend?",
    "the tx id is 4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b",
    "sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 is the empty hash",
    "my git commit 1f2e3d4c5b6a79880a1b2c3d4e5f60718293a4b5 fixed it",
    "abc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4 is not an address",
    "a word like bc1 or tb1 alone is nothing, nor is bcrt1q",
    "Base58-ish 1111111111111111111114oLvT2 with a burn-address checksum is fine",
    "lno1 is a prefix, lno1abc is not an offer, and lnotes are notes",
    "tark1 and ark1 alone mean nothing: ark1qqqqqqqq",
    "0x0000000000000000000000000000000000000000 is the zero address, no USDT here",
    "call me at +1 555 123 4567 or mail someone@example.com today",
    "https://example.com/bitcoin/path?amount=1 is a web page",
    `see https://mempool.space/address/${BC1Q} for the history`,
    `explorer: https://etherscan.io/address/${EVM} (USDT)`,
    `https://arkade.example/${BARK_TESTNET}`,
    "bitcoin: the currency, not a link",
    "ethereum:not-an-address@1 and usdt",
  ])("%s", (text) => {
    const money = findMoney(text);
    // The burn address is a valid base58check mainnet address: the only one here that counts.
    if (text.startsWith("Base58-ish")) expect(money).toMatchObject({ type: "onchain", request: { network: "mainnet" } });
    else expect(money).toBeNull();
  });
});

describe("the chat list's line", () => {
  it("names the format and the network in words", () => {
    expect(previewText(`bitcoin:${bcrt1q()}?amount=0.0001`)).toBe("₿ Bitcoin address · Test money · 10,000 test sats");
    expect(previewText(BC1Q)).toBe("₿ Bitcoin address · Real money");
    expect(previewText(bolt12Offer({ chains: ["regtest"], amountMsat: 5_000_000 }))).toBe("⚡ Lightning offer · Test money · 5,000 test sats");
    expect(previewText(BARK_TESTNET)).toBe("Ark address · Test money");
    expect(previewText(`USDT: ${EVM}`)).toBe("USDT address");
  });

  // Before, a Lightning invoice said only "⚡ Lightning invoice · 250,000 sats", whatever its chain.
  it("says whether a Lightning invoice is test or real money, as the other formats do", () => {
    const words = bech32.decode(REGTEST_INVOICE as `${string}1${string}`, false).words;
    expect(previewText(REGTEST_INVOICE)).toBe("⚡ Lightning invoice · Test money · 250,000 test sats");
    expect(previewText(bech32.encode("lntbs2500u", words, false))).toBe("⚡ Lightning invoice · Test money · 250,000 test sats");
    expect(previewText(bech32.encode("lnbcrt", words, false))).toBe("⚡ Lightning invoice · Test money");
    expect(previewText(INVOICE)).toBe("⚡ Lightning invoice · Real money · 2,100 sats");
  });
});

// covers: payments.money.monero-card
describe("Monero addresses and monero: links", () => {
  describe("Monero addresses: Base58 blocks, Keccak checksum, network byte", () => {
    it.each([
      ["mainnet standard", XMR_MAINNET, "standard", "mainnet", "mainnet"],
      ["mainnet subaddress", XMR_SUBADDRESS, "subaddress", "mainnet", "mainnet"],
      ["mainnet integrated", XMR_INTEGRATED, "integrated", "mainnet", "mainnet"],
      ["stagenet standard", XMR_STAGENET, "standard", "stagenet", "testnet"],
      ["stagenet subaddress", XMR_STAGENET_SUBADDRESS, "subaddress", "stagenet", "testnet"],
      ["stagenet integrated", XMR_STAGENET_INTEGRATED, "integrated", "stagenet", "testnet"],
      ["testnet standard", XMR_TESTNET, "standard", "testnet", "testnet"],
      ["testnet integrated", XMR_TESTNET_INTEGRATED, "integrated", "testnet", "testnet"],
    ])("reads a %s address", (_, address, kind, chain, network) => {
      expect(decodeMoneroAddress(address)).toEqual({ kind, chain, network });
    });

    it("decodes the integrated address's payment ID where Monero put it", () => {
      const bytes = moneroBase58Decode(XMR_INTEGRATED)!;
      expect(Buffer.from(bytes.subarray(65, 73)).toString("hex")).toBe("0123456789abcdef");
    });

    it.each([
      ["a broken checksum (last character)", corrupt(XMR_MAINNET)],
      ["a broken checksum (a key character)", XMR_MAINNET.slice(0, 40) + (XMR_MAINNET[40] === "a" ? "b" : "a") + XMR_MAINNET.slice(41)],
      ["a broken integrated checksum", corrupt(XMR_INTEGRATED)],
      ["a broken stagenet checksum", corrupt(XMR_STAGENET)],
      ["one character short", XMR_MAINNET.slice(0, -1)],
      ["one character long", XMR_MAINNET + "1"],
      ["an integrated address cut to a standard one's length", XMR_INTEGRATED.slice(0, 95)],
      ["a character outside Base58", XMR_MAINNET.slice(0, -1) + "0"],
      ["a Base58 block over 64 bits", "z".repeat(95)],
    ])("refuses %s", (_, address) => {
      expect(decodeMoneroAddress(address)).toBeNull();
    });

    it("reads XMR amounts to the piconero, and nothing else", () => {
      expect(xmrToPiconero("1")).toBe(1_000_000_000_000n);
      expect(xmrToPiconero("0.000000000001")).toBe(1n);
      expect(xmrToPiconero("12.5")).toBe(12_500_000_000_000n);
      for (const bad of ["", "1.", ".5", "1,5", "-1", "1e3", "0.0000000000001", "abc"]) expect(xmrToPiconero(bad)).toBeNull();
    });
  });

  describe("Monero in a message", () => {
    it("finds a bare address anywhere in the text, and keeps it in the text", () => {
      expect(findMoneroAddress(`pay me at ${XMR_SUBADDRESS} thanks`)).toEqual({
        request: { address: XMR_SUBADDRESS, kind: "subaddress", chain: "mainnet", network: "mainnet", uri: `monero:${XMR_SUBADDRESS}` },
        rest: `pay me at ${XMR_SUBADDRESS} thanks`,
      });
    });

    it("reads a monero: link's amount, name and description, and leaves other parameters out", () => {
      const text = `monero:${XMR_MAINNET}?tx_amount=0.25&recipient_name=Bob%27s%20shop&tx_description=Rent%20(May)&tx_payment_id=00&foo=bar.`;
      const found = findMoneroAddress(text)!;
      expect(found.request).toEqual({
        address: XMR_MAINNET, kind: "standard", chain: "mainnet", network: "mainnet", amount: 250_000_000_000n,
        recipientName: "Bob's shop", description: "Rent (May)",
        uri: `monero:${XMR_MAINNET}?tx_amount=0.25&recipient_name=Bob%27s%20shop&tx_description=Rent%20%28May%29`,
      });
      // Only the link's own characters: the sentence's full stop is not part of it.
      expect(found.rest).toBe(".");
      // What Desktop's opener takes (apps/desktop/src/commands.rs is_payment_link).
      expect(found.request.uri).toMatch(/^monero:[A-Za-z0-9?=&%.:_-]+$/);
    });

    it("cuts a link's name and description at 140 characters, so the link it hands on stays one Desktop and the extension open", () => {
      // Written raw, each character comes back as 9 in the link: 500 of them alone would be past Desktop's 4,096.
      const long = "家賃".repeat(250), quoted = "(Rent)".repeat(280);
      for (const text of [`monero:${XMR_INTEGRATED}?tx_amount=123456789012345.123456789012&recipient_name=${long}&tx_description=${long}`, `monero:${XMR_MAINNET}?recipient_name=${quoted}&tx_description=${quoted}`]) {
        const request = findMoneroAddress(text)!.request;
        expect([...request.recipientName!]).toHaveLength(140);
        expect([...request.description!]).toHaveLength(140);
        expect(request.uri.length).toBeLessThanOrEqual(4096);
        expect(request.uri).toMatch(/^monero:[A-Za-z0-9?=&%.:_-]{1,4096}$/);
      }
      // A cut never leaves half of a character pair (encodeURIComponent would throw on it).
      const emoji = findMoneroAddress(`monero:${XMR_MAINNET}?tx_description=a${"👻".repeat(200)}`)!.request;
      expect(emoji.description).toBe(`a${"👻".repeat(139)}`);
    });

    it("says a stagenet link is test money", () => {
      expect(findMoneroAddress(`MONERO:${XMR_STAGENET_INTEGRATED}`)?.request).toMatchObject({ chain: "stagenet", network: "testnet", kind: "integrated" });
    });

    it.each([
      ["a bad checksum", `monero:${corrupt(XMR_MAINNET)}`],
      ["an amount it cannot read", `monero:${XMR_MAINNET}?tx_amount=1,5`],
      ["several recipients", `monero:${XMR_MAINNET};${XMR_SUBADDRESS}?tx_amount=1;2`],
    ])("shows no card for a link with %s, nor for an address inside it", (_, text) => {
      expect(findMoneroAddress(text)).toBeNull();
      expect(findMoney(text)).toBeNull();
    });

    it("is not a card for a lookalike, an address glued to other letters, or one inside a web link", () => {
      expect(findMoneroAddress(`see ${corrupt(XMR_MAINNET)}`)).toBeNull();
      expect(findMoneroAddress(`x${XMR_MAINNET}`)).toBeNull();
      expect(findMoneroAddress(`https://xmrchain.net/search?value=${XMR_MAINNET}`)).toBeNull();
    });

    it("is a money card of its own, after the Bitcoin formats, with a chat list line", () => {
      expect(findMoney(`${XMR_INTEGRATED}`)).toMatchObject({ type: "monero", request: { kind: "integrated" } });
      expect(findMoney(`${BC1Q} or ${XMR_MAINNET}`)).toMatchObject({ type: "onchain" });
      expect(previewText(XMR_MAINNET)).toBe("Monero address · Real money");
      expect(previewText(XMR_STAGENET)).toBe("Monero address · Test money");
    });

    it("says a monero: link's amount in the chat list, in XMR as the card writes it", async () => {
      expect(previewText(`monero:${XMR_STAGENET}?tx_amount=1234.5`)).toBe("Monero address · Test money · 1,234.5 XMR");
      expect(previewText(`monero:${XMR_MAINNET}?tx_amount=0.000000000001`)).toBe("Monero address · Real money · 0.000000000001 XMR");
      await loadLocale("pt");
      expect(previewText(`monero:${XMR_STAGENET}?tx_amount=1234.5`, translatorFor("pt"))).toBe("Endereço Monero · Dinheiro de teste · 1.234,5 XMR");
    });
  });
});
