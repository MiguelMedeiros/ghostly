// covers: apps.pls-escrow-studio, payments.escrow.protocol
import { describe, expect, it } from "vitest";
import { parsePlsEscrowBlock as engineParsePlsEscrowBlock } from "@ghostly/browser/engine/escrowOps";
import { isPurePlsEscrowEnvelope } from "@ghostly/browser/shared/plsEscrowFilter";
import { extractFenceBodies, parseEscrowFrame, parsePlsMarketBlock, scanCommonMarkFences } from "@ghostly/core/plsEscrow";
import {
  extractPlsMarketBlocksFromText,
  parsePlsEscrowBlock as studioParsePlsEscrowBlock,
} from "../../miniapps/plsEscrowStudio/codec";

// Every reader of a ```pls-escrow, ```pls-escrow-card or ```pls-market fence reads it with core's one scan
// (scanCommonMarkFences): the engine, the timeline filter, and PLS Escrow Studio's Inspector and Market. This table
// (and a seeded fuzz over the same alphabet) runs each through its public entry and checks it finds exactly the blocks
// core's scan finds. In a template `{I}` is the reader's fence name, `{C}` its `-card` sibling, `{B}` a frame line.

const NOW = 1_760_000_000_000;
const FRAME = JSON.stringify({ t: "escrow", v: 1, op: "escrow.cancel", id: "esc_valid01abcde", ts: NOW, by: "buyer" });
const fill = (template: string, info: string) =>
  template.split("{I}").join(info).split("{C}").join(`${info}-card`).split("{B}").join(FRAME);
const bodyOf = (lines: string[]) => lines.join("\n");

const CASES: [string, string][] = [
  ["plain", "```{I}\n{B}\n```"],
  ["a body the reader refuses", "```{I}\nA\n```"],
  ["tilde target (only ``` opens one)", "~~~{I}\n{B}\n~~~"],
  ["4-backtick target (only ``` opens one)", "````{I}\n{B}\n````"],
  ["1-space indent", " ```{I}\n{B}\n ```"],
  ["3-space indent", "   ```{I}\n{B}\n   ```"],
  ["4-space indent (not a fence)", "    ```{I}\n{B}\n    ```"],
  ["tab indent (not a fence)", "\t```{I}\n{B}\n```"],
  ["CRLF", "```{I}\r\n{B}\r\n```\r\n"],
  ["outer ```` hides inner", "````md\n```{I}\n{B}\n```\n````"],
  ["outer ~~~ hides inner", "~~~\n```{I}\n{B}\n```\n~~~"],
  ["outer ``` hides inner, inner ``` closes it", "```\n```{I}\n{B}\n```"],
  ["closing longer", "```{I}\n{B}\n`````"],
  ["closing shorter than outer", "````\n```{I}\n{B}\n```\n````\n```{I}\n{B}\n```"],
  ["closing with text is not a close", "```{I}\n{B}\n``` x\n{B}\n```"],
  ["closing tilde does not close backtick", "```{I}\n{B}\n~~~\n```"],
  ["closing with trailing spaces", "```{I}\n{B}\n```   "],
  ["unclosed target", "```{I}\n{B}"],
  ["unclosed other fence", "```js\n{B}"],
  ["closed then unclosed", "```{I}\n{B}\n```\n```{I}\n{B}"],
  ["info trailing text", "```{I} extra\n{B}\n```"],
  ["info attributes", "```{I}{.json}\n{B}\n```"],
  ["info leading space", "``` {I}\n{B}\n```"],
  ["info trailing spaces", "```{I}   \n{B}\n```"],
  ["info trailing tab", "```{I}\t\n{B}\n```"],
  ["info with a backtick (not a fence)", "```{I}`\n{B}\n```"],
  ["other info", "```json\n{B}\n```"],
  ["the -card sibling", "```{C}\n{B}\n```"],
  ["a block and its -card sibling", "```{I}\n{B}\n```\n```{C}\n{B}\n```"],
  ["two blocks", "```{I}\n{B}\n```\ntext\n```{I}\n{B}\n```"],
  ["empty body", "```{I}\n```"],
  ["blank body", "```{I}\n\n```"],
  ["text around", "hello\n```{I}\n{B}\n```\nbye"],
  ["no fence", "just text"],
  ["a bare frame", "{B}"],
  ["prefix of info", "```{I}x\n{B}\n```"],
  ["uppercase info", "```PLS\n{B}\n```"],
  ["nested body keeps inner text", "```{I}\n  ~~~\n{B}\n```"],
  ["NBSP after the info", "```{I}\u00a0\n{B}\n```"],
  // A line break character that is not the line's ending, on the opening or the closing fence line.
  ["stray CR on the opening line", "```{I}\r\r\n{B}\n```"],
  ["stray CR on the closing line", "```{I}\n{B}\n```\r\r\nafter"],
  ["U+2028 on the opening line", "```{I}\u2028\n{B}\n```"],
  ["U+2028 on the closing line", "```{I}\n{B}\n```\u2028\nafter"],
  ["U+2029 on the opening line", "```{I}\u2029\n{B}\n```"],
  ["U+2029 on the closing line", "```{I}\n{B}\n```\u2029\nafter"],
];

// What each reader gives for the blocks core's scan finds, taken from its own answer to a canonical input.
const ENGINE_NONE = engineParsePlsEscrowBlock("no fence", NOW);
const ENGINE_MULTIPLE = engineParsePlsEscrowBlock(fill("```{I}\n{B}\n```\n```{I}\n{B}\n```", "pls-escrow"), NOW);
const STUDIO_EMPTY = studioParsePlsEscrowBlock("  ", NOW);
const STUDIO_UNCLOSED = studioParsePlsEscrowBlock("```pls-escrow\n", NOW);
const STUDIO_MULTIPLE = studioParsePlsEscrowBlock(fill("```{I}\n```\n```{I}\n```", "pls-escrow"), NOW);
const STUDIO_FRAME = studioParsePlsEscrowBlock(FRAME, NOW);
const STUDIO_NOT_JSON = studioParsePlsEscrowBlock("not json", NOW);

const readers: Record<string, { info: string; actual: (text: string) => unknown; expected: (text: string) => unknown }> = {
  engine: {
    info: "pls-escrow",
    actual: (text) => engineParsePlsEscrowBlock(text, NOW),
    expected: (text) => {
      const bodies = extractFenceBodies(text, "pls-escrow");
      if (!bodies || bodies.length === 0) return ENGINE_NONE;
      if (bodies.length > 1) return ENGINE_MULTIPLE;
      return parseEscrowFrame(bodies[0]!.trim(), NOW);
    },
  },
  timelineFilter: {
    info: "pls-escrow",
    actual: (text) => isPurePlsEscrowEnvelope({ text, timestamp: NOW, escrowProtocol: true }),
    expected: (text) => {
      if (!text.includes("```pls-escrow")) return false;
      const scan = scanCommonMarkFences(text, ["pls-escrow", "pls-escrow-card"]);
      if (scan.unclosed || scan.blocks.length === 0) return false;
      // No `{B}` is an escrow card, and no line of the alphabet is the summary line a client writes.
      const valid = scan.blocks.every(
        (block) => block.info === "pls-escrow" && parseEscrowFrame(bodyOf(block.bodyLines).trim(), NOW).ok,
      );
      return valid && scan.outsideLines.every((line) => line.trim() === "");
    },
  },
  studioInspector: {
    info: "pls-escrow",
    actual: (text) => studioParsePlsEscrowBlock(text, NOW),
    expected: (text) => {
      const trimmed = text.trim();
      if (!trimmed) return STUDIO_EMPTY;
      const scan = scanCommonMarkFences(trimmed, ["pls-escrow"]);
      if (scan.unclosed) return STUDIO_UNCLOSED;
      if (scan.blocks.length > 1) return STUDIO_MULTIPLE;
      const json = scan.blocks.length === 1 ? bodyOf(scan.blocks[0]!.bodyLines).trim() : trimmed;
      return json === FRAME ? STUDIO_FRAME : STUDIO_NOT_JSON;
    },
  },
  studioMarket: {
    info: "pls-market",
    actual: (text) => extractPlsMarketBlocksFromText(text),
    expected: (text) => {
      const scan = scanCommonMarkFences(text, ["pls-market"]);
      const errors: { index: number; code: string; reason: string }[] = [];
      scan.blocks.forEach((block, index) => {
        const parsed = parsePlsMarketBlock(`\`\`\`pls-market\n${bodyOf(block.bodyLines)}\n\`\`\``, { requireSenderPeer: true });
        if (!parsed.ok) errors.push({ index, code: parsed.code, reason: parsed.reason });
      });
      const raw = text.trim();
      if (scan.unclosed) {
        errors.push({ index: scan.blocks.length, code: "invalid_frame", reason: "Unclosed ```pls-market code fence" });
      } else if (scan.blocks.length === 0 && raw && !raw.startsWith("```") && !raw.startsWith("~~~")) {
        const single = parsePlsMarketBlock(raw, { requireSenderPeer: true });
        if (!single.ok) errors.push({ index: 0, code: single.code, reason: single.reason });
      }
      return { valid: [], errors };
    },
  },
};

/** The readers whose answer to `template` is not the one core's scan gives. */
function disagreements(template: string): string[] {
  return Object.entries(readers)
    .filter(([, reader]) => {
      const text = fill(template, reader.info);
      return JSON.stringify(reader.actual(text)) !== JSON.stringify(reader.expected(text));
    })
    .map(([name]) => name);
}

// mulberry32-style generator with a fixed seed: the same few thousand inputs on every run.
function seededRandom(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
}

function fuzzTemplates(count: number, seed: number): string[] {
  const rnd = seededRandom(seed);
  const pick = <T>(list: readonly T[]): T => list[rnd(list.length)]!;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const lines: string[] = [];
    const n = 1 + rnd(6);
    for (let j = 0; j < n; j++) {
      lines.push(
        rnd(4) === 0
          ? pick(["", " ", "    "]) + "{B}" + pick(["", "", " ", "\u00a0"])
          : pick(["", "", " ", "   ", "    ", "\t"]) +
              pick(["```", "```", "````", "~~~", "~~~~", "``", "", "A"]) +
              pick(["", "", "{I}", "{I}", " {I}", "{C}", "x", "`", "{I}`"]) +
              pick(["", "", "", " ", "\r", "\u2028", "\u2029", "\t", "\u00a0", " x", "\r\r"]),
      );
    }
    out.push(lines.join(pick(["\n", "\n", "\r\n"])));
  }
  return out;
}

describe("every reader of a pls fence finds the blocks core's one scan finds", () => {
  it("core's scan: the table's blocks", () => {
    const bodies = (template: string) => extractFenceBodies(fill(template, "pls-escrow"), "pls-escrow");
    const named = Object.fromEntries(CASES);
    expect(bodies(named["plain"]!)).toEqual([FRAME]);
    expect(bodies(named["tilde target (only ``` opens one)"]!)).toEqual([]);
    expect(bodies(named["4-space indent (not a fence)"]!)).toEqual([]);
    expect(bodies(named["CRLF"]!)).toEqual([FRAME]);
    expect(bodies(named["outer ```` hides inner"]!)).toEqual([]);
    expect(bodies(named["closing with text is not a close"]!)).toEqual([`${FRAME}\n\`\`\` x\n${FRAME}`]);
    expect(bodies(named["unclosed target"]!)).toBeNull();
    expect(bodies(named["closed then unclosed"]!)).toBeNull();
    expect(bodies(named["two blocks"]!)).toEqual([FRAME, FRAME]);
    expect(bodies(named["empty body"]!)).toEqual([""]);
    expect(bodies(named["info with a backtick (not a fence)"]!)).toEqual([]);
    for (const [name, template] of CASES.filter(([name]) => /^(stray CR|U\+2028|U\+2029)/.test(name))) {
      expect({ name, bodies: bodies(template) }).toEqual({ name, bodies: [FRAME] });
    }
    const scan = scanCommonMarkFences(fill("hello\n```{I}\n{B}\n```\n```{C}\nA\n```   \n ```x`\nbye", "pls-escrow"), [
      "pls-escrow",
      "pls-escrow-card",
    ]);
    expect(scan).toEqual({
      blocks: [
        { info: "pls-escrow", bodyLines: [FRAME], closeLine: "```" },
        { info: "pls-escrow-card", bodyLines: ["A"], closeLine: "```   " },
      ],
      outsideLines: ["hello", " ```x`", "bye"],
      unclosed: false,
    });
  });

  it("the engine, the timeline filter and the Studio agree with it on the table", () => {
    const disagreeing = CASES.map(([name, template]) => ({ name, readers: disagreements(template) })).filter(
      (row) => row.readers.length > 0,
    );
    expect(disagreeing).toEqual([]);
  });

  it("the engine, the timeline filter and the Studio agree with it on 3000 seeded inputs", () => {
    const templates = fuzzTemplates(3000, 7);
    const byReader: Record<string, number> = {};
    const examples: { template: string; readers: string[] }[] = [];
    for (const template of templates) {
      const readers = disagreements(template);
      for (const name of readers) byReader[name] = (byReader[name] ?? 0) + 1;
      if (readers.length > 0 && examples.length < 3) examples.push({ template, readers });
    }
    expect({ byReader, examples }).toEqual({ byReader: {}, examples: [] });
    // The fuzz reaches every outcome: blocks found, none, an open one, and a stray line break on a fence line.
    const found = templates.map((t) => extractFenceBodies(fill(t, "pls-escrow"), "pls-escrow"));
    expect(found.some((b) => b !== null && b.length > 0)).toBe(true);
    expect(found.some((b) => b !== null && b.length === 0)).toBe(true);
    expect(found.some((b) => b === null)).toBe(true);
    expect(templates.some((t, i) => /```\{I\}[\r\u2028\u2029]/.test(t) && (found[i]?.length ?? 0) > 0)).toBe(true);
  });
});
