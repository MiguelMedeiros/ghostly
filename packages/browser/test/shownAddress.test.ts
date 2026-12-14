import { expect, it } from "vitest";
import { shownAddress } from "../src/shared/shownAddress";
// covers: settings.network.turn

const said = (rows: [string, string][]) => {
  for (const [url, shown] of rows) {
    expect(shownAddress(url), url).toBe(shown);
    expect(shownAddress(url), url).not.toMatch(/s3cr3t|s3cret|cr3t|t0k|alice/);
  }
};

it("says an address without its user, password, query or fragment, and the rest as given", () => {
  said([
    ["turn:host?token=s3cr3t", "turn:host"],
    ["turns://user:s3cr3t@host:5349", "turns://host:5349"],
    ["turns:user:s3cr3t@turn.example:5349", "turns:turn.example:5349"],
    ["turns:user:s3cr3t@host:5349?transport=tcp", "turns:host:5349"],
    ["stuns:user:s3cr3t@host", "stuns:host"],
    ["stun:host/x", "stun:host/x"],
    ["turn:host:3478?transport=sctp", "turn:host:3478"],
    ["turn:host:3478?transport=udp&s3cr3t", "turn:host:3478"],
    ["turn:[::1]:3478?token=s3cr3t", "turn:[::1]:3478"],
    ["https://turn.example.org", "https://turn.example.org"],
    ["https://user:s3cr3t@turn.example.org/#s3cr3t", "https://turn.example.org/"],
    ["https://alice:s3cret@iroh.lan/?token=t0k", "https://iroh.lan/"],
    ["wss://alice:s3cret@relay.lan/#t0k", "wss://relay.lan/"],
    // Percent-encoded, `%40`, `%23` and `%3F` are no delimiters: `%3F` in the host is the host's text.
    ["turn:user%40x:s3cr3t%23y@host?token=s3cr3t%3F", "turn:host"],
    ["turn:host%3Ftoken=x/", "turn:host%3Ftoken=x/"],
    // A scheme is kept only before `://`, but for turn:, turns:, stun: and stuns:, as typed.
    ["s3cr3t:s3cr3t@host", "host"],
    ["user:pw@relay.example", "relay.example"],
    ["TURN:user:s3cr3t@host/", "TURN:host/"],
    ["Turns://user:s3cr3t@host/", "Turns://host/"],
  ]);
});

it("cuts a user or password at its last @, whatever else it holds", () => {
  said([
    ["turn:s3cr3t:s3@cr3t@host/", "turn:host/"],
    ["turn::s3cr3t@host/", "turn:host/"],
    ["turn:s3cr3t:@host/", "turn:host/"],
    ["turn:@host/", "turn:host/"],
    [`turn:${"s3cr3t".repeat(1700)}:${"s3cr3t".repeat(1700)}@host/`, "turn:host/"],
    // ESC/ANSI and bidi characters in the user go with it.
    ["turn:\u001b[31ms3cr3t‮:s3cr3t@host/", "turn:host/"],
  ]);
});

it("says neither the user nor the query when a ? or # comes before the last @, since that @ may be in either", () => {
  said([
    // The @ in the password: a raw ? or # there.
    ["turn:user:pa#s3cr3t@host", "turn:…"],
    ["turn:user:pa?s3cr3t@host", "turn:…"],
    ["turn:s3#cr3t:s3cr3t@host", "turn:…"],
    ["turn:user:p@ss#w?rd@host/", "turn:…"],
    ["https://alice:s3cr#et@relay.example", "https://…"],
    ["https://alice:s3cr?et@relay.example", "https://…"],
    ["http://alice:s3cr?et@relay.example", "http://…"],
    // The @ in the query or fragment.
    ["turn:host?username=me@example.org&credential=s3cr3t", "turn:…"],
    ["turn:host?token=ab@s3cr3t", "turn:…"],
    ["turn:host#frag@s3cr3t", "turn:…"],
    ["turn:user:s3cr3t@host?x=a@b&token=s3cr3t", "turn:…"],
    ["https://relay.example.org/?user=me@example.org&token=s3cr3t", "https://…"],
    ["https://relay.example.org/#a@s3cr3t", "https://…"],
    // No scheme to keep.
    ["relay.example.org/?user=me@example.org&token=s3cr3t", "…"],
  ]);
});

it("keeps a scheme other than turn:, turns:, stun: and stuns: only if it is ws, wss, http or https", () => {
  said([
    // A password that starts with `//`, no scheme typed: the user is no scheme.
    ["alice://s3cr3t@host/", "host/"],
    ["alice:s3cr3t@host/", "host/"],
    ["ftp://alice:s3cr3t@host/", "host/"],
    ["WSS://alice:s3cr3t@relay.lan/", "WSS://relay.lan/"],
    ["http://alice:s3cr3t@relay.lan/", "http://relay.lan/"],
    ["ws://relay.lan/", "ws://relay.lan/"],
  ]);
});

it("says at most 32 characters of an address, with no control, format or line-separator character", () => {
  expect(shownAddress(`turn:${"a".repeat(32)}`)).toBe(`turn:${"a".repeat(32)}`);
  expect(shownAddress(`wss://${"a".repeat(33)}`)).toBe(`wss://${"a".repeat(32)}…`);
  expect(shownAddress(`wss://${"😀".repeat(40)}`)).toBe(`wss://${"😀".repeat(32)}…`);
  expect(shownAddress("wss://re\u001b[31mlay\u009b.lan‮/\u0007")).toBe("wss://re�[31mlay�.lan�/�");
  expect(shownAddress("wss://a\u2028b\u2029c\u200bd\ufeffe/")).toBe("wss://a�b�c�d�e/");
});

it("says only the scheme of a key pasted as an address, or (hidden) with no scheme", () => {
  const nsec = `nsec1${"q".repeat(58)}`;
  const hex = "0123456789abcdef".repeat(4);
  expect(shownAddress(nsec)).toBe("(hidden)");
  expect(shownAddress(`wss://${nsec}`)).toBe("wss://…");
  expect(shownAddress(`NSEC1${"Q".repeat(58)}`)).toBe("(hidden)");
  expect(shownAddress(hex)).toBe("(hidden)");
  expect(shownAddress(`wss://${hex}`)).toBe("wss://…");
  expect(shownAddress(`https://relay.example/${hex.toUpperCase()}`)).toBe("https://…");
  expect(shownAddress(`turn:alice:pw@${hex}:3478`)).toBe("turn:…");
  // 63 or 65 hex characters, or a word that only holds `nsec1`, are a host name like another.
  expect(shownAddress(`wss://${hex.slice(1)}`)).toBe(`wss://${hex.slice(1, 33)}…`);
  expect(shownAddress(`wss://${"a".repeat(121)}`)).toBe(`wss://${"a".repeat(32)}…`);
  expect(shownAddress("wss://relaynsec1.example/")).toBe("wss://relaynsec1.example/");
});

it("reads a long address at once, a run of ? or # with no @ included", () => {
  for (const mark of ["?", "#"]) {
    const url = `turn:host${mark.repeat(1024 * 1024)}`;
    const start = performance.now();
    expect(shownAddress(url)).toBe("turn:host");
    expect(performance.now() - start, mark).toBeLessThan(100);
  }
});
