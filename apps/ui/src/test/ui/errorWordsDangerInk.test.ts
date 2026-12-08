// covers: app.accessibility
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The lines that say why the first chat, the first wallet, the unlock or a setting did not work: a link's join failure,
 * an invite's refused Copy, the lock screen's wrong password, a wallet kind's failure and its Try again, a field's
 * error, Clear all data's failure, a relay's refusal, a camera or microphone refused. Danger's own red (a fill's and an
 * icon's colour) read 3.5-4.5:1 there on dark themes; the words take danger's ink, 4.5:1 or more in every theme.
 * Borders and rings stay danger's red: a component's edge needs 3:1, which it has.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const CSS = readFileSync(join(SRC, "index.css"), "utf8");

function blocks(css: string): { selector: string; body: string }[] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
}

function themes(): { name: string; vars: Record<string, string> }[] {
  const all = blocks(CSS).filter(b => b.selector.startsWith(":root")).map(({ selector, body }) => {
    const vars: Record<string, string> = {};
    for (const [, name, value] of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[name] = value.trim();
    return { selector, vars };
  });
  const base = (scheme: "dark" | "light") => all.find(b => scheme === "dark" ? b.selector.startsWith(":root,") : b.selector.startsWith(':root[data-theme="light"],'))!.vars;
  return ["classic", "monochrome", "cyan", "purple"].flatMap(color => (["dark", "light"] as const).map(scheme => {
    const own = all.find(b => b.selector.includes(`[data-theme="${scheme}"][data-color-theme="${color}"]`))!.vars;
    return { name: `${color} ${scheme}`, vars: { ...base(scheme), ...own } };
  }));
}

const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const luminance = (channels: number[]) => {
  const [r, g, b] = channels.map(c => c / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: number[], b: number[]) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const over = (color: string, alpha: number, under: string) => rgb(color).map((c, i) => c * alpha + rgb(under)[i] * (1 - alpha));

/** Every class list a file spells out: string literals, and template literals without their `${…}` parts. */
function classLists(file: string): { line: number; classes: string }[] {
  const source = ts.createSourceFile(file, readFileSync(join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: { line: number; classes: string }[] = [];
  const add = (node: ts.Node, classes: string) => out.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, classes });
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) add(node, node.text);
    else if (ts.isTemplateExpression(node)) add(node, [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" "));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const FILL_RED_WORDS = /(?:^|\s)text-danger(?=\s|$)/;
const INK = /(?:^|\s)text-danger-ink(?=\s|$)/;

/** Each file with the error lines in danger's ink it must keep. */
const ERROR_LINES: Record<string, number> = {
  "components/QRCode.tsx": 1,
  "components/LockScreen.tsx": 3, // wrong password, too many attempts (and a muted call's button, already in ink)
  "components/wallet/NewWalletDialog.tsx": 1,
  "components/ui/FieldError.tsx": 1,
  "pages/Settings.tsx": 1,
  "components/NetworkSettings.tsx": 1,
  "components/MediaSettings.tsx": 2,
};

/** A rule's `color` in a component's stylesheet, through the stylesheet's own custom properties. */
function wordColour(file: string, selector: string): string | undefined {
  const rules = blocks(readFileSync(join(SRC, file), "utf8"));
  const own = rules.find(r => r.selector === selector)?.body.match(/(?:^|[;{\s])color:\s*([^;]+)/)?.[1].trim();
  const local = own?.match(/^var\((--[\w-]+)\)$/)?.[1];
  if (!local || local.startsWith("--color-")) return own;
  const defined = rules.map(r => r.body.match(new RegExp(`${local}:\\s*([^;]+);`))?.[1].trim()).find(Boolean);
  return defined ?? own;
}

describe("first-run error words", () => {
  it("are in danger's ink, never danger's fill red, in each component that shows one", () => {
    const offenders = Object.keys(ERROR_LINES).flatMap(file =>
      classLists(file).filter(({ classes }) => FILL_RED_WORDS.test(classes)).map(({ line, classes }) => `${file}:${line} ${classes}`));
    expect(offenders).toEqual([]);
    for (const [file, count] of Object.entries(ERROR_LINES))
      expect(classLists(file).filter(({ classes }) => INK.test(classes)), file).toHaveLength(count);
  });

  it("a link's join failure and a wallet kind's Try again take danger's ink in their stylesheets; the ring keeps the red", () => {
    expect(wordColour("components/pairing/pairing-scene.css", ".ps-failure")).toBe("var(--color-danger-ink)");
    expect(wordColour("components/wallet/new-wallet.css", ".new-wallet-action[data-kind=error]")).toBe("var(--color-danger-ink)");
    expect(readFileSync(join(SRC, "components/wallet/new-wallet.css"), "utf8")).toContain("box-shadow:inset 0 0 0 1.5px var(--color-danger)}");
  });

  it("read at WCAG AA (4.5:1) on every background they sit on, in every theme", () => {
    const list = themes();
    expect(list).toHaveLength(8);
    expect(CSS).toContain("--color-danger-ink: var(--theme-danger-ink);");
    const failures = list.flatMap(({ name, vars }) => [
      // The pairing card: surface-alt at 95% over the chat (link join failure, invite Copy).
      { on: "pairing card over chat-bg", under: over(vars["theme-surface-alt"], 0.95, vars["theme-chat-bg"]) },
      { on: "pairing card over app-bg", under: over(vars["theme-surface-alt"], 0.95, vars["theme-app-bg"]) },
      // The lock screen, a wallet kind's card, Settings' cards and pages.
      ...["app-bg", "surface", "surface-alt", "sidebar-bg", "panel-header"].map(surface => ({ on: surface, under: rgb(vars[`theme-${surface}`]) })),
    ].map(({ on, under }) => {
      const ratio = contrast(rgb(vars["theme-danger-ink"]), under);
      return ratio < 4.5 ? `${name}: ${vars["theme-danger-ink"]} on ${on} is ${ratio.toFixed(2)}:1` : null;
    })).filter(Boolean);
    expect(failures).toEqual([]);
  });
});
