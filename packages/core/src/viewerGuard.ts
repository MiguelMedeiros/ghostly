import { concatBytes, utf8Encode } from "./bytes";
import type { HeaderList } from "./frames";

/**
 * Hide my IP from contacts and a contact's shared app: no policy keeps a page off WebRTC (CSP does not cover ICE, its
 * `webrtc 'block'` is not in Chromium or WebKit, and no permissions policy names it), and a `new RTCPeerConnection` with
 * a STUN server the contact names shows that server this device's address. While the setting is on, this script runs
 * first in the app's page: Desktop's window runs it in every frame itself, and the web runner puts it first in each
 * HTML page (`guardViewerAnswer`). It:
 * - deletes the WebRTC constructors (every `RTC…` and `webkitRTC…` name), as Desktop's app runner does;
 * - opens every new window with `noopener`, so the page never holds a window it did not run in;
 * - runs in a frame's window before the page holds it: what a frame element hands out (`contentWindow`,
 *   `contentDocument`, `getSVGDocument`) is guarded first, in a shadow tree too, and the frames of the document are
 *   gone over as one loads (an empty frame's first load fires as it is put in the page) and as the page changes,
 *   passing by a frame of another origin without touching it (its prototype reads as null);
 * - watches a window's new document when the window keeps what it ran there (Chromium keeps a frame's window, written in
 *   the page's HTML, for the document that comes after its first, empty one; Desktop runs it again in each): it leaves
 *   `ghostlyWebRtcGuard` in the window (fixed in place), which the look over the frames and a run there again call to
 *   listen for frames' loads on the window's current document and watch it, with what it took when it first ran;
 * - puts itself first in each `srcdoc` frame, in the shadow trees the page makes too, and, with `VIEWER_GUARD_CSP`,
 *   refuses `javascript:` URLs (its own Trusted Types default policy: one passes every other string on as it is, or,
 *   once the page made its own `default` policy, to that one's rules: the page's `createPolicy("default")` gets the
 *   guard's policy back with them, and the copy of itself it puts in a `srcdoc` frame skips them; where a policy is
 *   there before it, the clipboard guard's in a web page, it leaves that one as it is);
 * - refuses a declarative shadow root the page's script would make (`setHTMLUnsafe`, `Document.parseHTMLUnsafe`,
 *   `document.write`, a write split in two too): its `srcdoc` frames would be out of the guard's sight;
 * - listens for frames' loads again after `document.open()`, which takes every listener of the document away, and
 *   before what a `document.write()` or `writeln()` gives is parsed: one with no insertion point (the page has loaded)
 *   runs those same open steps without `open()`, so an empty write goes first, for the browser to run them (or not, as
 *   it would for the page's), and the scripts the page writes run with frames' loads listened for. One of those three
 *   called on another window's document (`Document.prototype.write.call(frame.contentDocument, …)`) is handed to that
 *   window's own method, so the guard there listens again (a window whose own is this one again throws);
 * - starts a worker made from a `blob:` URL of the page's own (`URL.createObjectURL` in that window) from a script of its
 *   own that makes a pass-through Trusted Types `default` policy there first and then runs the page's (`importScripts`;
 *   for a module worker, a static `import` of the policy's module, then of the page's): such a worker takes the page's
 *   policy, Trusted Types included, and no guard runs in it to make one. A `SharedWorker` made twice from one blob gets
 *   the same script, so it is the same worker; the page's revoke of the blob's URL drops the guard's own a minute later.
 *   A `data:` worker, and a blob made in another window, in a worker or already revoked, run as they were. Once per
 *   window, whichever guard runs first (`ghostlyWorkerGuard`, `CLIPBOARD_GUARD_SCRIPT` does the same).
 * - takes out each `<script type="speculationrules">` as it is put in the page or given that type, a shadow tree the
 *   page makes included: Chromium would prefetch or prerender the pages it lists on a server the contact names, which
 *   no policy covers (`'unsafe-inline'` lets inline rules in); the `Speculation-Rules` header is not passed on
 *   (`VIEWER_DROPPED_HEADERS`).
 * It goes over the whole page once, then only over what each change put in it and the elements whose `srcdoc` or
 * `type` it set, so no change costs more as the page grows. It uses nothing the page can change after it ran (the
 * page's own code runs later, in the same realm).
 *
 * What a script put in the page cannot do, so where the viewer does not run it per document this is not a guarantee:
 * a frame's window read by its index (`window[0]`, never through the frame element) while the frame's page is still
 * on its way, and a `srcdoc` frame or speculation rules inside a shadow tree written in the HTML the page itself sends,
 * run before the guard is there.
 * No backslash, `${` or backtick in it: Desktop's copy (`SERVICE_GUARD`, apps/desktop/src/viewer.rs) is the same text.
 */
export const VIEWER_GUARD_SCRIPT = `(function noWebRtc(w) {
  "use strict";
  try {
    const apply = Reflect.apply;
    const own = "<script>(" + noWebRtc + ")(window)<" + "/script>";
    for (const name of Object.getOwnPropertyNames(w)) {
      if (/^(webkit)?RTC/.test(name)) { try { delete w[name]; } catch (e) {} }
    }
    const again = Object.getOwnPropertyDescriptor(w, "ghostlyWebRtcGuard");
    if (again) { if (typeof again.value === "function") again.value(); return; }
    const types = w.trustedTypes;
    let passing = false;
    if (types && !types.defaultPolicy) {
      try {
        let rules = null;
        const rule = (kind) => (input, type, sink) => {
          if (kind === "createScript" && sink === "Location href") return null;
          if (passing || rules === null) return input;
          return rules[kind] ? apply(rules[kind], undefined, [input, type, sink]) : null;
        };
        const members = ["createHTML", "createScript", "createScriptURL"];
        const create = types.createPolicy;
        const policy = apply(create, types, ["default", { createHTML: rule(members[0]), createScript: rule(members[1]), createScriptURL: rule(members[2]) }]);
        const named = String;
        const Mistyped = w.TypeError;
        Object.getPrototypeOf(types).createPolicy = function createPolicy(name, options) {
          if (this !== types || rules !== null || named(name) !== "default") return apply(create, this, arguments);
          const given = { createHTML: null, createScript: null, createScriptURL: null };
          for (let i = 0; i < members.length; i++) {
            const found = options ? options[members[i]] : undefined;
            if (found === undefined || found === null) continue;
            if (typeof found !== "function") throw new Mistyped("The policy's " + members[i] + " is not a function");
            given[members[i]] = found;
          }
          rules = given;
          return policy;
        };
      } catch (e) {}
    }
    const open = w.open;
    const opener = function (url, target) {
      apply(open, this, [url === undefined ? "" : url, target === undefined ? "_blank" : target, "noopener"]);
      return null;
    };
    w.open = opener;
    const describe = Object.getOwnPropertyDescriptor;
    const define = Object.defineProperty;
    const above = Object.getPrototypeOf;
    const shut = (inner) => {
      try {
        if (!inner || inner === w || apply(above, null, [inner]) === null) return;
        if ("RTCPeerConnection" in inner || "webkitRTCPeerConnection" in inner) return noWebRtc(inner);
        const again = describe(inner, "ghostlyWebRtcGuard");
        if (again && typeof again.value === "function") apply(again.value, undefined, []);
      } catch (e) {}
    };
    const count = describe(w, "length").get;
    const view = describe(w.Document.prototype, "defaultView").get;
    const slice = String.prototype.slice;
    const sweep = () => {
      try { for (let i = apply(count, w, []); i-- > 0;) shut(w[i]); } catch (e) {}
    };
    const listen = w.EventTarget.prototype.addEventListener;
    let home = w.document;
    const away = (doc) => {
      const there = apply(view, doc, []);
      return there !== null && there !== w ? there : null;
    };
    const reopen = w.Document.prototype.open;
    w.Document.prototype.open = function () {
      if (arguments.length > 2) return apply(opener, w, [arguments[0], arguments[1]]);
      const there = away(this);
      if (there !== null) return apply(there.Document.prototype.open, this, arguments);
      const got = apply(reopen, this, arguments);
      if (this === home) { try { apply(listen, home, ["load", sweep, true]); } catch (e) {} }
      return got;
    };
    const text = String;
    const lower = String.prototype.toLowerCase;
    const index = String.prototype.indexOf;
    const Refused = w.TypeError;
    const shadowed = (html) => apply(index, apply(lower, html, []), ["shadowrootmode"]) >= 0;
    const refuse = () => { throw new Refused("A declarative shadow root is not allowed here"); };
    for (const [owner, name] of [[w.Element.prototype, "setHTMLUnsafe"], [w.ShadowRoot && w.ShadowRoot.prototype, "setHTMLUnsafe"], [w.Document, "parseHTMLUnsafe"]]) {
      const real = owner && owner[name];
      if (typeof real !== "function") continue;
      owner[name] = function (html) {
        const checked = text(html);
        if (shadowed(checked)) refuse();
        return apply(real, this, arguments.length > 1 ? [checked, arguments[1]] : [checked]);
      };
    }
    let tail = "";
    const blank = w.Document.prototype.write;
    for (const name of ["write", "writeln"]) {
      const real = w.Document.prototype[name];
      if (typeof real !== "function") continue;
      w.Document.prototype[name] = function () {
        let checked = "";
        for (let i = 0; i < arguments.length; i++) checked += text(arguments[i]);
        if (shadowed(tail + checked)) refuse();
        tail = apply(slice, tail + checked, [-16]);
        const there = away(this);
        if (there !== null) return apply(there.Document.prototype[name], this, [checked]);
        if (this === home) {
          apply(blank, home, [""]);
          try { apply(listen, home, ["load", sweep, true]); } catch (e) {}
        }
        return apply(real, this, [checked]);
      };
    }
    for (const kind of ["HTMLIFrameElement", "HTMLFrameElement", "HTMLObjectElement", "HTMLEmbedElement"]) {
      const proto = w[kind] && w[kind].prototype;
      for (const name of ["contentWindow", "contentDocument", "getSVGDocument"]) {
        const found = proto && describe(proto, name);
        const key = found && found.get ? "get" : "value";
        if (!found || typeof found[key] !== "function") continue;
        const read = found[key];
        found[key] = function () {
          const got = apply(read, this, arguments);
          try { shut(name === "contentWindow" ? got : apply(view, got, [])); } catch (e) {}
          return got;
        };
        try { define(proto, name, found); } catch (e) {}
      }
    }
    const { getAttribute, setAttribute, removeAttribute, attachShadow } = w.Element.prototype;
    const size = describe(w.NodeList.prototype, "length").get;
    const first = (frame) => {
      const doc = apply(getAttribute, frame, ["srcdoc"]);
      if (doc === null || apply(slice, doc, [0, own.length]) === own) return;
      passing = true;
      try { apply(setAttribute, frame, ["srcdoc", own + doc]); } catch (e) { apply(removeAttribute, frame, ["srcdoc"]); }
      passing = false;
    };
    const trim = String.prototype.trim;
    const drop = w.Element.prototype.remove;
    const unruled = (script) => {
      const type = apply(getAttribute, script, ["type"]);
      if (type !== null && apply(lower, apply(trim, type, []), []) === "speculationrules") apply(drop, script, []);
    };
    const Observer = w.MutationObserver;
    const observe = Observer.prototype.observe;
    const getter = (kind, name) => {
      try {
        const found = describe(kind.prototype, name);
        return found && typeof found.get === "function" ? found.get : null;
      } catch (e) { return null; }
    };
    const kindOf = getter(w.MutationRecord, "type");
    const targetOf = getter(w.MutationRecord, "target");
    const addedOf = getter(w.MutationRecord, "addedNodes");
    const nodeType = getter(w.Node, "nodeType");
    const { matches, querySelectorAll: within } = w.Element.prototype;
    const piecemeal = kindOf !== null && targetOf !== null && addedOf !== null && nodeType !== null && typeof matches === "function" && typeof within === "function";
    const framed = "iframe[srcdoc]";
    const check = (node) => {
      if (apply(nodeType, node, []) !== 1) return false;
      if (apply(matches, node, [framed])) first(node);
      else if (apply(matches, node, ["script"])) unruled(node);
      return true;
    };
    const each = (node) => {
      if (!check(node)) return;
      const frames = apply(within, node, [framed]);
      for (let i = apply(size, frames, []); i-- > 0;) first(frames[i]);
      const scripts = apply(within, node, ["script"]);
      for (let i = apply(size, scripts, []); i-- > 0;) unruled(scripts[i]);
    };
    const watch = (root, all) => {
      const look = () => {
        try {
          const frames = apply(all, root, [framed]);
          for (let i = apply(size, frames, []); i-- > 0;) first(frames[i]);
        } catch (e) {}
        try {
          const scripts = apply(all, root, ["script"]);
          for (let i = apply(size, scripts, []); i-- > 0;) unruled(scripts[i]);
        } catch (e) {}
      };
      const changed = (records) => {
        let whole = !piecemeal;
        try {
          for (let r = 0; !whole && r < records.length; r++) {
            const record = records[r];
            check(apply(targetOf, record, []));
            if (apply(kindOf, record, []) !== "childList") continue;
            const added = apply(addedOf, record, []);
            for (let i = apply(size, added, []); i-- > 0;) each(added[i]);
          }
        } catch (e) { whole = true; }
        if (whole) look();
        sweep();
      };
      apply(observe, new Observer(changed), [root, { subtree: true, childList: true, attributes: true, attributeFilter: ["srcdoc", "type"] }]);
      look();
      sweep();
      return root;
    };
    const inShadow = w.DocumentFragment.prototype.querySelectorAll;
    if (attachShadow) {
      w.Element.prototype.attachShadow = function () {
        const root = apply(attachShadow, this, arguments);
        try { watch(root, inShadow); } catch (e) {}
        return root;
      };
    }
    if (w.trustedTypes && w.URL && w.Blob && !describe(w, "ghostlyWorkerGuard")) {
      try {
        define(w, "ghostlyWorkerGuard", { value: true });
        const construct = Reflect.construct;
        const json = JSON.stringify;
        const later = w.setTimeout;
        const Blob = w.Blob;
        const sized = describe(Blob.prototype, "size").get;
        const make = w.URL.createObjectURL;
        const revoke = w.URL.revokeObjectURL;
        const policy = "if (self.trustedTypes && !self.trustedTypes.defaultPolicy) { try { self.trustedTypes.createPolicy('default', { createHTML: (s) => s, createScript: (s) => s, createScriptURL: (s) => s }); } catch (e) {} }";
        const script = (code) => apply(make, null, [new Blob([code], { type: "text/javascript" })]);
        const known = { __proto__: null };
        let first = null;
        w.URL.createObjectURL = function createObjectURL(object) {
          const made = apply(make, this, arguments);
          try { apply(sized, object, []); known[made] = { blob: object, inner: null, classic: null, module: null }; } catch (e) {}
          return made;
        };
        w.URL.revokeObjectURL = function revokeObjectURL(url) {
          try {
            const key = text(url);
            const entry = known[key];
            if (entry) {
              delete known[key];
              const ours = [entry.inner, entry.classic, entry.module];
              apply(later, w, [() => { for (let i = 0; i < 3; i++) { if (ours[i] !== null) apply(revoke, null, [ours[i]]); } }, 60000]);
            }
          } catch (e) {}
          return apply(revoke, this, arguments);
        };
        const start = (url, options) => {
          const entry = known[text(url)];
          if (!entry) return url;
          const kind = options && typeof options === "object" && options.type === "module" ? "module" : "classic";
          if (entry[kind] === null) {
            if (entry.inner === null) entry.inner = apply(make, null, [entry.blob]);
            if (kind === "module" && first === null) first = script(policy);
            entry[kind] = script(kind === "module" ? "import " + json(first) + "; import " + json(entry.inner) + ";" : policy + " importScripts(" + json(entry.inner) + ");");
          }
          return entry[kind];
        };
        for (const name of ["Worker", "SharedWorker"]) {
          const Real = w[name];
          if (typeof Real !== "function") continue;
          const started = function (url) {
            if (new.target === undefined) return apply(Real, this, arguments);
            const args = [];
            for (let i = 0; i < arguments.length; i++) args[i] = arguments[i];
            if (args.length > 0) { try { args[0] = start(url, args[1]); } catch (e) {} }
            return construct(Real, args, new.target);
          };
          define(started, "name", { value: name });
          started.prototype = Real.prototype;
          define(Real.prototype, "constructor", { value: started, writable: true, enumerable: false, configurable: true });
          w[name] = started;
        }
      } catch (e) {}
    }
    const all = w.Document.prototype.querySelectorAll;
    const enter = () => {
      apply(listen, home, ["load", sweep, true]);
      watch(home, all);
    };
    try {
      define(w, "ghostlyWebRtcGuard", { value: () => {
        const doc = w.document;
        if (doc !== home) { home = doc; enter(); }
      } });
    } catch (e) {}
    enter();
  } catch (e) {}
})(window)`;

/** `VIEWER_GUARD_SCRIPT`'s hash, as a CSP source: a contact's own policy that would refuse it is given it (`allowingViewerGuard`). */
export const VIEWER_GUARD_HASH = "'sha256-XdydGdiA/luiNhJCnI/f9AEJiKKU5MO9fDbwXvYHT5k='";

/**
 * With the guard, where it is put in the page and not run by the viewer in every frame: frames only from the app's own
 * origin (a `data:` or `blob:` frame would run before the guard could), and Trusted Types, which hands each
 * `javascript:` URL to the guard's policy before it runs.
 */
export const VIEWER_GUARD_CSP = "frame-src 'self'; object-src 'self'; require-trusted-types-for 'script'";

/**
 * `VIEWER_GUARD_CSP` for a worker's own script: no Trusted Types. A worker has no `javascript:` URL, no `execCommand`
 * and no WebRTC for a guard to keep, and no guard runs in it to make the `default` policy, so Trusted Types there
 * would refuse its every `importScripts`, `eval` and `new Function`.
 */
export const VIEWER_WORKER_GUARD_CSP = "frame-src 'self'; object-src 'self'";

/**
 * And for a page the guards are put in where nothing runs them in a frame's new window as it commits (the web's
 * services worker, apps/web/src/svc/worker.ts): no frame and no object at all. The page reads a frame's window by its
 * index (`window[0]`) from the moment a page of its origin commits there, before the guard's first script in it runs,
 * and keeps that window's `execCommand`.
 */
export const VIEWER_NO_FRAMES_CSP = "frame-src 'none'; object-src 'none'";

/** The `destination` of a worker's own script: its answer's policy is the worker's. */
const WORKER_DESTINATIONS = new Set(["worker", "sharedworker", "serviceworker"]);

/** Refuses every script of a page the guard cannot be put first in. */
const NO_SCRIPTS_CSP = "script-src 'none'";

/**
 * The same for any page but a PDF, a picture (not SVG), a video or a sound: no frames either. A browser renders HTML
 * under more types than say so (`application/unknown`, `unknown/unknown`, `*\/*`, a part of `multipart/x-mixed-replace`),
 * and such a page can frame a page of its origin sent with no charset of its own, which takes the framing page's
 * (UTF-16, ISO-2022-JP), where the guard put first in it would read as text. Those few keep their frames (a browser
 * shows them in one).
 */
const NO_SCRIPTS_OR_FRAMES_CSP = "script-src 'none'; frame-src 'none'; object-src 'none'";

/**
 * And for any of them but a PDF: an origin of its own. Its window is a realm the guard never ran in, and the app's page
 * reads it by its index (`window[0]`) from the moment it commits; the guard's own look at a frame comes at its `load`,
 * which the contact holds off for as long as it likes (an answer that never ends). A PDF keeps its origin: a PDF viewer
 * may refuse a sandboxed frame, and Chromium's loads as it commits, so the guard reaches it then.
 */
const OWN_ORIGIN_CSP = "sandbox allow-forms";

/** The `Sec-Fetch-Dest` (a request's `destination`) of a page: the ones the guard goes into. */
const DOCUMENT_DESTINATIONS = new Set(["document", "iframe", "frame", "object", "embed", "fencedframe"]);

/** A script `guardViewerAnswer` puts first in each page, and its hash, as a CSP source. */
export interface PageGuard { script: string; hash: string }

/** The WebRTC guard, the one `guardViewerAnswer` puts in when it is given none. */
export const WEBRTC_GUARD: PageGuard = { script: VIEWER_GUARD_SCRIPT, hash: VIEWER_GUARD_HASH };

/**
 * A contact's `Content-Security-Policy` value (one policy or several, joined by commas), each given the guards' hashes
 * where it would refuse an inline script: in the directive that governs `<script>` elements (`script-src-elem`, else
 * `script-src`, else `default-src`), unless it lets every inline script run already. Nothing else of it changes.
 */
export function allowingViewerGuard(value: string, hashes: readonly string[] = [VIEWER_GUARD_HASH]): string {
  return value.split(",").map((policy) => {
    const directives = policy.split(";");
    const names = directives.map((directive) => directive.trim().split(/\s+/)[0].toLowerCase());
    const at = ["script-src-elem", "script-src", "default-src"].map((name) => names.indexOf(name)).find((index) => index >= 0);
    if (at === undefined) return policy;
    const sources = directives[at].trim().split(/\s+/).slice(1).map((source) => source.toLowerCase());
    // A nonce, a hash or 'strict-dynamic' turns 'unsafe-inline' off.
    const everyInline = sources.includes("'unsafe-inline'") && !sources.some((source) => source.startsWith("'nonce-") || /^'sha(256|384|512)-/.test(source) || source === "'strict-dynamic'");
    if (everyInline) return policy;
    directives[at] = `${directives[at].trimEnd()} ${hashes.join(" ")}`;
    return directives.join(";");
  }).join(",");
}

const at = (bytes: Uint8Array, offset: number, text: string, anyCase = false) => {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) {
    let byte = bytes[offset + i];
    if (anyCase && byte >= 0x41 && byte <= 0x5a) byte += 0x20;
    if (byte !== text.charCodeAt(i)) return false;
  }
  return true;
};

const find = (bytes: Uint8Array, from: number, text: string) => {
  for (let i = from; i + text.length <= bytes.length; i++) if (at(bytes, i, text)) return i;
  return -1;
};

/**
 * Where the guard goes in an HTML page that starts with `head`: after a byte order mark, blank space, comments and the
 * doctype (before them the page would turn to quirks mode), so before anything that can run or set a policy. Null when
 * `head` ends before that is known and more is coming (`done` false).
 */
export function viewerGuardOffset(head: Uint8Array, done: boolean): number | null {
  return guardOffsetFrom(head, done, { from: 0, seen: 0 });
}

/**
 * Where `guardOffsetFrom` stopped in a head too short to tell: everything before `from` is settled (whole comments,
 * blank space), and the close of what starts there was looked for up to `seen`. A head read a chunk at a time goes on
 * from there, so a page sent a byte at a time costs as little as one sent whole.
 */
interface GuardLook { from: number; seen: number }

/** Too short to tell: what starts at `from` is looked at again with more, its close from about `seen` on. */
function wait(look: GuardLook, from: number, seen: number): null {
  look.from = from;
  look.seen = seen;
  return null;
}

/** `viewerGuardOffset` going on from `look`, which it moves along when the head is too short to tell. */
function guardOffsetFrom(head: Uint8Array, done: boolean, look: GuardLook): number | null {
  // A part of a byte order mark: before it, the guard would leave the page with none (and windows-1252 for UTF-8).
  if (look.from === 0 && !done && head.length < 3 && at(head, 0, "ï»¿".slice(0, head.length))) return null;
  let offset = look.from === 0 && at(head, 0, "ï»¿") ? 3 : look.from;
  // Its close was looked for up to `seen`: again from a little before, in case it was cut in two there.
  const after = (start: number) => (offset === look.from ? Math.max(start, look.seen - 3) : start);
  for (;;) {
    while (offset < head.length && [0x09, 0x0a, 0x0c, 0x0d, 0x20].includes(head[offset])) offset++;
    if (offset >= head.length) return done ? offset : wait(look, offset, head.length);
    let end: number;
    if (at(head, offset, "<!--")) {
      // `<!-->` and `<!--->` end at once.
      if (at(head, offset + 4, ">")) end = offset + 5;
      else if (at(head, offset + 4, "->")) end = offset + 6;
      else {
        const ends = ["-->", "--!>"].map((close) => [find(head, after(offset + 4), close), close.length]).filter(([index]) => index >= 0).sort(([a], [b]) => a - b);
        end = ends.length ? ends[0][0] + ends[0][1] : -1;
      }
    } else if (at(head, offset, "<!doctype", true)) {
      const close = find(head, after(offset), ">");
      if (close >= 0) return close + 1;
      end = -1;
    } else if (at(head, offset, "<!") || at(head, offset, "<?")) {
      const close = find(head, after(offset), ">");
      end = close >= 0 ? close + 1 : -1;
    } else if (offset === head.length - 1 && head[offset] === 0x3c) {
      // A lone `<`: a doctype or a comment may start there.
      if (!done) return wait(look, offset, head.length);
      return offset;
    } else {
      return offset;
    }
    // Unfinished: more is needed, or, at the end of the page, the guard goes before it.
    if (end < 0) return done ? offset : wait(look, offset, head.length);
    offset = end;
  }
}

/** How far into a page the guard is looked for a place in: past it, it goes where the look stopped. */
const LOOK_BYTES = 64 * 1024;

/**
 * A contact's answer as a viewer serves it where it cannot run `guards` in every frame itself (the web runner; the
 * WebRTC guard while Hide my IP from contacts is on, unless it is given others): the contact's policies take the guards'
 * hashes (`allowingViewerGuard`) and `VIEWER_GUARD_CSP` goes along. A page (`destination`, null when the browser did not say)
 * that is HTML gets the guards first in it, in their order; one they cannot be put in (another type, more than one type, a
 * compressed, UTF-16 or ISO-2022-JP body, a type with a quote or a backslash in it, an escape byte before the guard's
 * place) runs no script at all, and but for a PDF has an origin of its own (`OWN_ORIGIN_CSP`). Anything that is not a
 * page passes as it was. With `frames` false, a page the guards are put in frames nothing (`VIEWER_NO_FRAMES_CSP`). The
 * caller adds Ghostly's own policy as before.
 */
export async function guardViewerAnswer(headers: HeaderList, body: AsyncIterable<Uint8Array>, destination: string | null, guards: readonly PageGuard[] = [WEBRTC_GUARD], frames = true): Promise<{ headers: HeaderList; body: AsyncIterable<Uint8Array> }> {
  const hashes = guards.map((guard) => guard.hash);
  const out: HeaderList = headers.map(([name, value]) => [name, name.toLowerCase() === "content-security-policy" ? allowingViewerGuard(value, hashes) : value]);
  const worker = destination !== null && WORKER_DESTINATIONS.has(destination.toLowerCase());
  out.push(["content-security-policy", worker ? VIEWER_WORKER_GUARD_CSP : VIEWER_GUARD_CSP]);
  if (destination !== null && !DOCUMENT_DESTINATIONS.has(destination.toLowerCase())) return { headers: out, body };
  const values = (name: string) => headers.filter(([n]) => n.toLowerCase() === name).map(([, value]) => value.toLowerCase().trim());
  // One type, said once: of two (two headers, or a list in one) a browser reads the last, which may not be the one read here.
  const types = values("content-type");
  const type = types.length === 1 && !types[0].includes(",") ? types[0] : "";
  // UTF-16 by any of its names (`unicode`, `ucs-2`, `csunicode`...), resolved as a browser does, or ISO-2022-JP (whose
  // escapes switch the decoder to two-byte text): the guard's bytes would not read as a script there. Every `charset=` counts, and a type with a quote or a backslash in it is not read at all
  // (a browser reads quoted strings, which can hide a charset or spell one with escapes): none of these runs scripts.
  // A name no browser knows falls back to an encoding that reads them.
  const unreadable = [...type.matchAll(/(?:^|;)\s*charset\s*=\s*"?([^";\s]+)/g)].some(([, label]) => {
    try { return /^(utf-16|iso-2022-jp$)/.test(new TextDecoder(label).encoding); } catch { return false; }
  });
  const essence = type.split(";")[0].trim();
  const html = essence === "text/html" && !unreadable && !/["\\]/.test(type);
  const noFrames = !/^(application\/pdf$|image\/(?!svg)|video\/|audio\/)/.test(essence);
  const refused: [string, string] = ["content-security-policy", [noFrames ? NO_SCRIPTS_OR_FRAMES_CSP : NO_SCRIPTS_CSP, ...(essence === "application/pdf" ? [] : [OWN_ORIGIN_CSP])].join("; ")];
  const encoded = values("content-encoding").some((encoding) => !["", "identity"].includes(encoding));
  const noScripts = () => ({ headers: [...out, refused], body });
  if (!html || encoded) return noScripts();

  const iterator = body[Symbol.asyncIterator]();
  // The head grows into room that doubles, and is looked at from where the last look stopped: a page sent in many
  // small chunks is read once, not once per chunk.
  let room = new Uint8Array(0);
  let head: Uint8Array = room;
  let done = false;
  let offset: number | null = null;
  const look: GuardLook = { from: 0, seen: 0 };
  while (offset === null) {
    const next = await iterator.next();
    if (next.done) done = true;
    else {
      if (head.length + next.value.length > room.length) {
        const more = new Uint8Array(Math.max(room.length * 2, head.length + next.value.length));
        more.set(head);
        room = more;
      }
      room.set(next.value, head.length);
      head = room.subarray(0, head.length + next.value.length);
    }
    offset = guardOffsetFrom(head, done || head.length >= LOOK_BYTES, look);
  }
  const rest: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => iterator };
  const resumed = async function* (first: Uint8Array) {
    if (first.length) yield first;
    if (!done) yield* rest;
  };
  // A byte order mark of UTF-16, or an escape before the guard's place: the guard's bytes would not read as a script
  // there. The escape is how ISO-2022-JP (the one stateful encoding a browser decodes, by the header or by a `<meta>`
  // the page has after the guard) turns to two-byte text; a page has no other use for one in a comment or the doctype.
  if ((head[0] === 0xfe && head[1] === 0xff) || (head[0] === 0xff && head[1] === 0xfe) || head.subarray(0, offset).includes(0x1b)) {
    return { headers: [...out, refused], body: resumed(head) };
  }
  // Nothing to run in an empty answer (a HEAD, a 304): it stays empty.
  if (done && head.length === 0) return { headers: out, body: resumed(head) };
  const guarded = concatBytes(head.subarray(0, offset), utf8Encode(guards.map((guard) => `<script>${guard.script}</script>`).join("")), head.subarray(offset));
  const kept = out.filter(([name]) => name.toLowerCase() !== "content-length");
  return { headers: frames ? kept : [...kept, ["content-security-policy", VIEWER_NO_FRAMES_CSP]], body: resumed(guarded) };
}
