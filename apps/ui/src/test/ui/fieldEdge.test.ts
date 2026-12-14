import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { escapeRegExp } from "../regExp";

// covers: app.accessibility

/**
 * A text field (the shared one of Profile and the wallets, Settings, Network, the Settings and chat searches, the
 * message composer, Profile's name, an attachment's caption, a group's Rename, a new group's name, a store's app search, the device dialogs' and the name step's, Join's paste
 * field, the lock screen's password) has an edge
 * at 3:1 or more on what is around it, in every colour theme (WCAG 1.4.11): its fill is the panel's or close to it, so
 * a pale border, or none, left a filled or empty field with no visible boundary.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
const CSS = read("index.css");

/** Each theme block's custom properties, by its selector list (as switchOff.test.ts reads them). */
function blocks(): { selector: string; vars: Record<string, string> }[] {
  const out: { selector: string; vars: Record<string, string> }[] = [];
  for (const match of CSS.matchAll(/(:root[^{,]*(?:,\s*:root[^{,]*)*)\{([^}]*)\}/g)) {
    const vars: Record<string, string> = {};
    for (const [, name, value] of match[2].matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[name] = value.trim();
    out.push({ selector: match[1].trim(), vars });
  }
  return out;
}

/** The 8 themes (4 colour themes, dark and light): each one's own block over its scheme's base block. */
function themes(): { name: string; scheme: "dark" | "light"; vars: Record<string, string> }[] {
  const all = blocks();
  const base = (scheme: "dark" | "light") => all.find(b => scheme === "dark" ? b.selector.startsWith(":root,") : b.selector.startsWith(':root[data-theme="light"],'))!.vars;
  return ["classic", "monochrome", "cyan", "purple"].flatMap(color => (["dark", "light"] as const).map(scheme => {
    const own = all.find(b => b.selector.includes(`[data-theme="${scheme}"][data-color-theme="${color}"]`))!.vars;
    return { name: `${color} ${scheme}`, scheme, vars: { ...base(scheme), ...own } };
  }));
}

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** A Tailwind colour name (`border-<name>`, `ring-<name>`, `var(--color-<name>)`) to its colour in one theme; null when it draws nothing. */
function resolve(color: string, vars: Record<string, string>): string | null {
  if (color === "transparent") return null;
  const alias = CSS.match(new RegExp(`--color-${color}: var\\(--(theme-[\\w-]+)(?:, var\\(--(theme-[\\w-]+)\\))?\\);`));
  if (!alias) return null;
  return vars[alias[1]] ?? (alias[2] ? vars[alias[2]] : undefined) ?? null;
}

/** The colour class of a field's resting edge in a class list: a plain `border-<c>` or an inset `ring-<c>`, not a state's. */
function restingEdge(classes: string): string | null {
  for (const cls of classes.split(/\s+/)) {
    if (cls.includes(":")) continue;
    const edge = cls.match(/^(?:border|ring)-([a-z][\w-]*)$/);
    if (edge && !["inset", "none"].includes(edge[1])) return edge[1];
  }
  return null;
}

/** A class string in `file`, found by a piece of it unique to that field. */
function classesWith(file: string, marker: string): string {
  const found = [...read(file).matchAll(/"([^"\n]*)"/g)].map(m => m[1]).find(s => s.includes(marker));
  expect(found, `${file}: ${marker}`).toBeTruthy();
  return found!;
}

/** The composer's well edge per scheme (composer.css): `--composer-well-edge`, dark from :root, light from its own block. */
function composerEdge(scheme: "dark" | "light"): string | null {
  const css = read("components/composer/composer.css");
  const block = (selector: string) => css.match(new RegExp(`${escapeRegExp(selector)} \\{([^}]*)\\}`))?.[1] ?? "";
  const edge = (body: string) => body.match(/--composer-well-edge:\s*([^;]+);/)?.[1].trim();
  const value = (scheme === "light" ? edge(block(':root[data-theme="light"]')) : undefined) ?? edge(block(":root"));
  return value?.match(/^var\(--color-([\w-]+)\)$/)?.[1] ?? value ?? null;
}

const FIELDS: { name: string; edge: (scheme: "dark" | "light") => string | null }[] = [
  { name: "the shared field (Profile's name in chats, wallets, identities)", edge: () => restingEdge(classesWith("components/wallet/ui.tsx", "w-full min-w-0 bg-surface-alt text-text-primary px-3 py-2")) },
  { name: "Settings' fields (nickname, password)", edge: () => restingEdge(classesWith("pages/Settings.tsx", "w-full min-w-0 px-3 py-2 min-h-10 bg-input-bg")) },
  { name: "Network's fields (relays, Iroh, HyperDHT, push, TURN)", edge: () => restingEdge(classesWith("components/NetworkSettings.tsx", "w-full min-w-0 px-3 py-2 min-h-10 bg-input-bg")) },
  { name: "Settings search", edge: () => restingEdge(classesWith("components/settings/SettingsMenu.tsx", "ps-9 pe-3 py-2 min-h-10 bg-input-bg")) },
  { name: "Search chats", edge: () => restingEdge(classesWith("components/Sidebar.tsx", "bg-search-bg rounded-lg px-3 py-1.5")) },
  { name: "Profile's name", edge: () => restingEdge(classesWith("pages/Profile.tsx", "bg-transparent text-xl font-semibold")) },
  { name: "the message composer", edge: composerEdge },
  { name: "the attachment sheet's caption", edge: () => restingEdge(classesWith("components/composer/AttachmentSheet.tsx", "w-full min-h-10 px-3 rounded-lg")) },
  { name: "a group's Rename field", edge: () => restingEdge(classesWith("components/GroupMembersDialog.tsx", "min-w-0 flex-1 rounded-md")) },
  { name: "a new group's name", edge: () => restingEdge(classesWith("components/NewGroupDialog.tsx", "w-full rounded-lg bg-input-bg")) },
  { name: "a store's app search", edge: () => restingEdge(classesWith("pages/Apps.tsx", "w-full max-md:min-h-11 rounded-lg")) },
  { name: "the device dialogs' and the name step's field", edge: () => restingEdge(deviceField()) },
  { name: "Join's paste field", edge: () => restingEdge(joinPaste()) },
  { name: "the lock screen's password", edge: () => restingEdge(`${lockPassword()} ${lockRestingEdge()}`) },
];

/** The device dialogs' shared `field` (DeviceDialog.tsx), which the name step uses too. */
function deviceField(): string {
  const found = read("components/devices/DeviceDialog.tsx").match(/export const field = "([^"]*)"/)?.[1];
  expect(found, "DeviceDialog.tsx: field").toBeTruthy();
  return found!;
}
const joinPaste = () => classesWith("components/JoinDialog.tsx", "w-full resize-none rounded-lg bg-input-bg p-3");
/** The lock screen's password: its classes up to the `${error ? … : …}` that picks the edge colour. */
function lockPassword(): string {
  const found = read("components/LockScreen.tsx").match(/`(w-full bg-surface text-text-primary [^`$]*)/)?.[1];
  expect(found, "LockScreen.tsx: the password's classes").toBeTruthy();
  return found!;
}
/** The lock screen's password edge when no wrong password was typed: the other side of its `error ? … : …`. */
function lockRestingEdge(): string {
  const found = read("components/LockScreen.tsx").match(/error\s*\?\s*"[^"]*animate-shake[^"]*"\s*:\s*"([^"]*)"/)?.[1];
  expect(found, "LockScreen.tsx: the password's resting edge").toBeTruthy();
  return found!;
}

/** A field's placeholder colour class (`placeholder-<c>` or `placeholder:text-<c>`); null leaves the preflight's half-strength text. */
function placeholderInk(classes: string): string | null {
  for (const cls of classes.split(/\s+/)) {
    const ink = cls.match(/^placeholder(?:-|:text-)([a-z][\w-]*)$/);
    if (ink) return ink[1];
  }
  return null;
}

/** Fields whose placeholder is the only hint of what goes in them, on their own fill: read at 4.5:1 or more (WCAG 1.4.3). */
const PLACEHOLDERS: { name: string; classes: () => string; fill: string }[] = [
  { name: "the device dialogs' field", classes: deviceField, fill: "input-bg" },
  { name: "Join's paste field", classes: joinPaste, fill: "input-bg" },
  { name: "the lock screen's password", classes: lockPassword, fill: "surface" },
];

/**
 * Fields whose focus once showed only as their edge turning from the muted ink to the accent, 1.1-1.3:1 apart, or as
 * a 1 px ring: they draw a 2 px ring with the focus.
 */
const FOCUSED: { name: string; classes: () => string }[] = [
  { name: "the attachment sheet's caption", classes: () => classesWith("components/composer/AttachmentSheet.tsx", "w-full min-h-10 px-3 rounded-lg") },
  { name: "a group's Rename field", classes: () => classesWith("components/GroupMembersDialog.tsx", "min-w-0 flex-1 rounded-md") },
  { name: "a new group's name", classes: () => classesWith("components/NewGroupDialog.tsx", "w-full rounded-lg bg-input-bg") },
];

/** The colour of a 2 px focus ring in a class list (`focus:` or `focus-visible:`), null without one. */
function focusRing(classes: string): string | null {
  const list = classes.split(/\s+/);
  if (!list.some(cls => /^focus(?:-visible)?:ring-2$/.test(cls))) return null;
  for (const cls of list) {
    const ring = cls.match(/^focus(?:-visible)?:ring-([a-z][\w-]*)$/);
    if (ring && !["inset", "offset"].includes(ring[1])) return ring[1];
  }
  return null;
}

/** Every surface a field is drawn on or filled with: the panels, the cards, the page, the chat, a field's own fill. */
const SURFACES = ["app-bg", "sidebar-bg", "chat-bg", "panel-header", "surface", "surface-alt", "input-bg", "search-bg"];

describe("a text field's edge", () => {
  const list = themes();

  it("reads at 3:1 or more on every surface around it, in every colour theme", () => {
    expect(list).toHaveLength(8);
    const failures = FIELDS.flatMap(field => list.flatMap(({ name, scheme, vars }) => {
      const token = field.edge(scheme);
      const color = token ? resolve(token, vars) : null;
      if (!color) return [`${field.name}, ${name}: no edge (${token ?? "none"})`];
      return SURFACES.map(surface => {
        const ratio = contrast(color, vars[`theme-${surface}`]);
        return ratio < 3 ? `${field.name}, ${name}: ${token} ${color} on ${surface} is ${ratio.toFixed(2)}:1` : null;
      });
    })).filter(Boolean);
    expect(failures).toEqual([]);
  });

  it("shows the focus with a 2 px ring at 3:1 or more on every surface around it, in every colour theme", () => {
    const failures = FOCUSED.flatMap(field => list.flatMap(({ name, vars }) => {
      const token = focusRing(field.classes());
      const color = token ? resolve(token, vars) : null;
      if (!color) return [`${field.name}, ${name}: no focus ring (${token ?? "none"})`];
      return SURFACES.map(surface => {
        const ratio = contrast(color, vars[`theme-${surface}`]);
        return ratio < 3 ? `${field.name}, ${name}: focus ${token} ${color} on ${surface} is ${ratio.toFixed(2)}:1` : null;
      });
    })).filter(Boolean);
    expect(failures).toEqual([]);
  });

  it("has a placeholder at 4.5:1 or more on the field's own fill, in every colour theme", () => {
    const failures = PLACEHOLDERS.flatMap(field => list.flatMap(({ name, vars }) => {
      const token = placeholderInk(field.classes());
      const color = token ? resolve(token, vars) : null;
      if (!color) return [`${field.name}, ${name}: no placeholder colour (${token ?? "none"})`];
      const ratio = contrast(color, vars[`theme-${field.fill}`]);
      return ratio < 4.5 ? [`${field.name}, ${name}: placeholder ${token} ${color} on ${field.fill} is ${ratio.toFixed(2)}:1`] : [];
    }));
    expect(failures).toEqual([]);
  });
});
