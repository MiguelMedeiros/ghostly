import { describe, expect, it } from "vitest";
import { labelMisleads, parseMessage } from "../../lib/parse";

// covers: chat.rich.mdlinks

const link = (text: string) => parseMessage(text).flatMap((b) => (b.type === "paragraph" ? b.segments : [])).find((s) => s.type === "atom");

describe("a link's text with a slash that is not a path's", () => {
  // The division slash, the fraction slash, the big solidus and a backslash: drawn like "/", so "https:∕/paypal.md"
  // reads as an address, not as a file in a path.
  const slashes = ["∕", "⁄", "⧸", "\\"];

  it("reads a host after a look-alike of the scheme's slashes", () => {
    for (const slash of slashes) {
      for (const label of [`https:${slash}/paypal.md`, `http:${slash}/bank.sh`, `https:${slash}${slash}/paypal.md`]) {
        expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
      }
    }
    for (const label of ["https:\\\\/paypal.md", "https:/ノ/paypal.md", "https:ノ/paypal.md", "https:./paypal.md"]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
    }
    expect(link("[https:∕/paypal.md](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
  });

  // Letters and signs drawn as a colon: the triangular and raised colons, the modifier letter colon, the ratio, the
  // presentation, small and fullwidth colons, the Armenian full stop, Hebrew sof pasuq, Syriac, runic, Mongolian and
  // Lisu ones. Some are letters, so they would read as part of a folder's name. Then ones no list of colons had: the
  // Devanagari and Gujarati visarga and the Tibetan rnam bcad (marks, so part of a name too), two dot punctuation, the
  // vertical two dot leader, the Ethiopic wordspace, the Manchu full stop and the Tibetan gter tsheg.
  const colons = [
    "ː",
    "˸",
    "꞉",
    "∶",
    "︓",
    "﹕",
    "：",
    "։",
    "׃",
    "܃",
    "܄",
    "᛬",
    "᠃",
    "ꓽ",
    "ः",
    "ઃ",
    "ཿ",
    "⁚",
    "︰",
    "፡",
    "᠉",
    "༔",
  ];

  it("reads a look-alike of the scheme's colon as one", () => {
    for (const colon of colons) {
      for (const label of [`https${colon}ノ/paypal.md`, `https${colon}/ノ/paypal.md`, `https${colon}∕/paypal.md`, `http${colon}ノ/bank.sh`]) {
        expect(labelMisleads(label, "https://evil.example/login"), `U+${colon.codePointAt(0)!.toString(16)} ${label}`).toBe(true);
      }
    }
    expect(link("[httpsːノ/paypal.md](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
  });

  it("reads the path as drawn, not as a reading turns it into dots", () => {
    // NFKC makes the vertical two dot leader ".." and the vertical ellipsis "..."; a dot below (U+0323), a ring below,
    // the Thai phinthu, the musical dot (U+1D16D) and the middle dot each read as "." on the slash they sit on. The
    // reading is an ASCII path ("https.././paypal.md"); what is drawn is "https", a colon and two slashes.
    for (const label of [
      "https︰/̣/paypal.md",
      "https︰/̥/paypal.md",
      "https︙/̣/paypal.md",
      "http︰/̣/bank.sh",
      "https︰/ฺ/paypal.md",
      "https︰/\u{1d16d}/paypal.md",
      "https︰/·/paypal.md",
      "https︰/̣/̣/paypal.md",
    ]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
    }
    expect(link("[https︰/̣/paypal.md](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
    for (const label of ["https:/̣/paypal.md", "https︰//paypal.md", "https⁚/̣/paypal.md"]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
    }
  });

  it("reads a name after a scheme as the host unless a host comes first", () => {
    // "https://./paypal.md": a real scheme, then a folder no host reading takes, so the name would read as the host.
    for (const label of [
      "https://./paypal.md",
      "https://../paypal.md",
      "https://.../paypal.md",
      "https://~/paypal.md",
      "https://-/paypal.md",
      "https://_/paypal.md",
      "https://l/paypal.md",
      "http://./bank.sh",
      "`https://./paypal.md`",
      "**https://./paypal.md**",
      "(https://./paypal.md)",
      '"https://./paypal.md"',
      "<https://./paypal.md>",
      "https://./paypal.md.",
      "https://localhost/paypal.md",
    ]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
    }
    expect(link("[https://./paypal.md](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
    expect(labelMisleads("https://github.com/docs/CHAT.md", "https://github.com/MiguelMedeiros/ghostly")).toBe(false);
    expect(labelMisleads("http://10.0.0.1/docs/CHAT.md", "http://10.0.0.1/")).toBe(false);
  });

  it("reads a long path in linear time", () => {
    const start = performance.now();
    expect(labelMisleads(`${"a/".repeat(16_000)}paypal.md`, "https://github.com/MiguelMedeiros/ghostly")).toBe(false);
    // A path broken right before the name: each start of a forward match would run to the break.
    expect(labelMisleads(`${"a/".repeat(16_000)}∕/paypal.md`, "https://github.com/MiguelMedeiros/ghostly")).toBe(true);
    // Many file names, in many paths and in one: each word is read once.
    expect(labelMisleads("a/b.md ".repeat(8_000), "https://github.com/MiguelMedeiros/ghostly")).toBe(false);
    expect(labelMisleads(`x/${"a.md/".repeat(11_000)}`, "https://github.com/MiguelMedeiros/ghostly")).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("still leaves a file in a path alone", () => {
    for (const label of [
      "docs/CHAT.md",
      "`docs/CHAT.md`",
      "**docs/CHAT.md**",
      "(docs/CHAT.md)",
      '"docs/CHAT.md"',
      "<docs/CHAT.md>",
      "see docs/CHAT.md.",
      "docs/CHAT.md, then",
      "./README.md",
      "./scripts/build.sh",
      "../scripts/run.sh",
      "../a/b.py",
      "~/notes/todo.md",
      "/etc/init.sh",
      "see apps/ui/README.md",
    ]) {
      expect(labelMisleads(label, "https://github.com/MiguelMedeiros/ghostly"), label).toBe(false);
    }
    expect(labelMisleads("https://github.com/README.md", "https://github.com/MiguelMedeiros/ghostly")).toBe(false);
    expect(labelMisleads("https://github.com/docs/CHAT.md", "https://github.com/MiguelMedeiros/ghostly")).toBe(false);
    // The host before the path is still read.
    expect(labelMisleads("https://paypal.com/docs/CHAT.md", "https://github.com/MiguelMedeiros/ghostly")).toBe(true);
    expect(labelMisleads("paypal.com/docs/CHAT.md", "https://github.com/MiguelMedeiros/ghostly")).toBe(true);
  });

  it("reads a name after a folder in other letters than ASCII as a host", () => {
    // Any of them could be drawn as a colon or a slash; the bubble shows the address instead (errs on the safe side).
    for (const label of ["httpsノ/paypal.md", "docsः/paypal.md", "relatórios/paypal.md", "docs/paypal.md·com"]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
    }
  });
});
